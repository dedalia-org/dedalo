# The diffusion engine

> See also: [Diffusion (system overview)](../core/system/diffusion.md) · [Diffusion data flow](diffusion_data_flow.md) · [Parser cookbook & reference](parsers.md) · [Publication API](publication_api/index.md) · [Exporting data](../using/exporting_data.md)

The **diffusion engine** is Dédalo's publication pipeline, built directly into
the work server (`src/diffusion/`): **one engine in one codebase**, driven by
the **diffusion ontology**, operated by the **`tool_diffusion` client**, and
producing the **published artifacts** — SQL tables and RDF / XML / Markdown /
CSV / JSON files. This page is the full technical reference: architecture,
lifecycle, formats, configuration. For the conceptual role of diffusion inside
Dédalo read [Diffusion (system overview)](../core/system/diffusion.md); for how
you *decide* what gets published read
[Diffusion data flow](diffusion_data_flow.md).

Standing spec: `engineering/DIFFUSION_SPEC.md`.

---

## Design in one sentence

> **One compiler, one resolver, one IR, many writers.** A schema source (the
> dd1190 diffusion ontology, or a tool_export column set — both live)
> compiles into an executable `PublicationPlan`; one streaming resolver turns
> plan + records into a typed intermediate representation; format writers are
> plugins that consume it and know nothing about ontology or resolution.

A little history: earlier Dédalo versions split publication across two runtimes
— resolution in the work server, parsing and MariaDB ownership in a separate
external engine — because that runtime could not sustain long publication runs.
In this server resolution is native, so that seam (per-record HTTP hops,
half-resolved wire payloads, a second public socket) is gone: what used to be a
runtime side-channel (`merge_columns`, `global_table_maps`, `empty_to_string`,
alias resolution, the virtual-tree walk itself) is now a *compile-time plan
concept*.

## Architecture

[![The diffusion API: the control plane enqueues a durable job, the scheduler spawns one runner process per job, and the runner compiles a plan and runs the selection, resolution, transform and writer stages, checkpointing after every batch](../assets/images/diagrams/diffusion_api.svg)](../assets/images/diagrams/diffusion_api.svg)

*Click the diagram to open it full size; the Mermaid view below is the same
architecture with the module names attached.*


```mermaid
flowchart TB
    subgraph CLIENT ["Client (byte-identical tool_diffusion)"]
        TD[tool_diffusion.js<br/>publish / status / cancel / panels]
    end

    subgraph SERVER ["Main TS server — CONTROL PLANE"]
        API[dd_diffusion_api actions<br/>session + CSRF + allowlist + SEC-13]
        Q[(dedalo_ts_diffusion_jobs<br/>durable job queue, Postgres)]
        SSE[SSE streams<br/>poll the job row]
        SCHED[scheduler + sweeper]
    end

    subgraph RUNNER ["Spawned runner process — DATA PLANE"]
        PLAN[PublicationPlan<br/>compiled from dd1190, cached]
        RES[Resolver<br/>selection → chains → gate]
        TRF[Transform<br/>runtime parser registry]
        PRJ[Projection<br/>5-rung lang ladder + policies]
        WRT[Format writers<br/>sql · csv · json · markdown · rdf · xml]
    end

    subgraph TARGETS ["Publication targets"]
        MDB[(MariaDB<br/>publication databases)]
        FILES[/media path<br/>rdf · xml · md · csv · json files/]
    end

    TD -->|RQO diffuse| API --> Q
    SCHED -->|claim FOR UPDATE SKIP LOCKED| Q
    SCHED -->|Bun.spawn --job uuid --epoch n| RUNNER
    RUNNER -->|heartbeat · progress · checkpoint| Q
    Q --> SSE --> TD
    PLAN --> RES --> TRF --> PRJ --> WRT
    WRT --> MDB
    WRT --> FILES
```

Two planes, one codebase:

- **Control plane (main server).** All client actions dispatch through the
  normal API gates. `diffuse` enqueues a **durable job** and answers with an SSE
  stream that *observes the job row* — the stream is a view, not the run.
- **Data plane (runner process).** A scheduler claims queued jobs
  (`FOR UPDATE SKIP LOCKED`, bounded by `DEDALO_DIFFUSION_MAX_RUNNERS`) and
  spawns `bun run src/diffusion/runner.ts --job <uuid> --epoch <attempt>`: same codebase, its own
  process — own memory ceiling, crash-isolated from the interactive API,
  killable. The runner communicates **exclusively** through the job row
  (heartbeat, progress, checkpoint, terminal state) plus the targets. Because
  there is zero runner↔server RPC, a runner daemon on **another machine** can
  claim from the same queue — placement is deployment, not architecture.

### The pipeline stages

| Stage | What happens | Module |
| --- | --- | --- |
| **A → B Compile** | The dd1190 element subtree (flat virtual tree: aliases resolved in place, consumed branches suppressed, parents paths) compiles into an immutable, JSON-serializable `PublicationPlan`: per-section field plans, ddo-map trees with parent linkage, parser split, column typing, policies, lang + recursion policy. Cached per ontology revision; any dd_ontology write invalidates via the core cache-invalidation hub. | `src/diffusion/plan/{virtual_tree,compile,cache,types,identifier}.ts` |
| **C Selection** | Keyset-batched cursor over the **sanitized** SQO (`WHERE section_id > cursor ORDER BY section_id LIMIT batch`; never OFFSET) + batched matrix reads (one `IN` query per batch). | `src/diffusion/resolve/selection.ts` |
| **D Resolution** | Per record: publication gate first (fail-closed), then the recursive ddo-tree chain walk — the previous engine's `resolve_chain` twin: per-locator recursion, cross-section hops with batched term/typology prefetch, breadth-first frontier for linked-section publishing (levels budget + per-run dedup + cycle guard), rewriter semantics (`parents`, truncations, `merge_columns`, `publication_unix_timestamp`, …). Output: typed `RecordIR` with `status: publish | unpublish`. | `src/diffusion/resolve/{resolver,rewriters,default_value,record_ir}.ts` |
| **E Transform** | The surviving runtime parsers run as **pure functions** over typed atoms — an exact port of the old parser-chain state machine, fed the same per-lang grouping. Unknown parser fn = loud compile error, never a silent skip. | `src/diffusion/resolve/transform.ts`, `src/diffusion/parsers/` |
| **F Projection** | The 5-rung language ladder (exact → nolan → main lang → any → null) collapses each field per output language; `empty_to_string` / `default_value` policies apply here, in exactly one place. Output: `ProjectedRow` per lang. | `src/diffusion/project/lang_ladder.ts` |
| **G Write** | The format writer for `properties->diffusion->type` consumes rows/records behind a fixed session contract: `ensureSchema()` once per run (serialized, outside row transactions), idempotent `writeRows`/`removeRecords` per batch, `close()` finalizes (merge/zip/counts). | `src/diffusion/writers/`, `src/diffusion/targets/mariadb/` |
| **H Ledger** | dd1758 activity rows (`published` per primary record), media markers, run report. | `src/core/diffusion_bridge/diffusion_delete.ts` (`logDiffusionActivity`) |

## From the user's click to a published row

1. **Click.** The (byte-identical) client builds the same RQO it always built —
   `{action:'diffuse', dd_api:'dd_diffusion_api', source, sqo, options}` — and,
   with `DEDALO_DIFFUSION_API_URL` absent from the environment payload, its own
   fallback posts it to the **main API**.
2. **Gate + enqueue (milliseconds).** Session, CSRF, action allowlist, read
   permission on the source section (SEC-13). The SQO is sanitized at the
   boundary; the plan is loaded from cache (or compiled — a bad parser fn or a
   label that fails the SQL-identifier chokepoint dies **here**, loudly). A job
   row is inserted; a partial-unique index guarantees **one active run per
   element + section** — the same user repeating the same request *attaches*
   to their running job instead of double-publishing; another user, or another
   selection, on a target with an active run is refused with
   `diffusion.target_busy` (409, retry when it finishes) and never sees the
   other run's progress. A new run past the limit of active jobs (10 per user,
   100 in total) is refused too, and nothing is queued. The HTTP response is the
   SSE stream.
3. **Claim + spawn.** The scheduler claims the job and spawns the runner
   process.
4. **The run.** Schema-ensure once, then the streaming batch loop
   (`DEDALO_DIFFUSION_BATCH_RECORDS`, default 500 records/batch): select →
   resolve → transform → project → cancel-flag check → **one fenced unit**:
   the publication target's lock (a second writer of the same database or
   directory waits — the job shows *Waiting for the publication target*),
   the job's lease re-checked, batched writes (~200-row multi-row upserts,
   PK `(section_id, lang)`), then the dd1758 rows, the batch's **run ledger**
   events and the **checkpoint** `{v: 2, cursor, run_started_at, processed,
   batch_seq, writer, errors}` and the progress update (the user's bar moves),
   all committed together → next batch. Unpublishable records become
   `removeRecords` calls (the typed successor of the old `fields:'delete'`
   sentinel); a record deleted from the archive while its batch waited is
   unpublished instead of written.
5. **Finish / disconnect / crash.** File formats merge + zip on `close()`; the
   final SSE chunk carries the result (tables summary, or
   `consolidated_files` + `diffusion_data` links for file runs). A closed
   browser changes nothing — the client reconnects later via
   `list_processes` → `get_process_status` by its deterministic process label.
   A dead runner is swept (stale heartbeat) and **re-queued from its
   checkpoint** (≤3 attempts). The resumed runner replays the job's run ledger
   — the relation frontier still to drain, the records already published, the
   files the run wrote — so its result, archives included, is
   **byte-identical** to an uninterrupted run's (gate
   `test/unit/diffusion_resume_ledger_native.test.ts`: a crash among the
   primaries, a crash in the frontier drain, a crash inside a batch's tail, a
   real `kill -9`), and its report keeps the error lines the batches before the
   crash produced (*Partial success*). A linked record unpublished while the
   run was down is not republished by the resume: the drain asks the
   publication gate against the record as it is then. When the element was
   changed in the ontology before the run is resumed, the run starts again from
   its first record, and says so, so no table mixes the old shape and the new. A cancelled run publishes no archive; an
   admin requeue resumes it.
6. **Deletes (the reverse path).** `section_record.delete()` calls the
   diffusion hook in-process: MariaDB rows deleted natively (per-target
   isolation, missing table/database = idempotent success), files unlinked,
   failures ledgered as dd1758 `unpublish_pending` and retried on boot,
   opportunistically, or from the tool button. A diffusion failure never blocks
   the work-system delete. An unpublish **fails closed**: a row turns
   `unpublished` only when the removal is proven. A database the publication
   user is denied (errno 1044) proves nothing and stays pending; a record that
   is publishable again when the retry runs (restored from the Time Machine,
   flagged Yes again) is never removed, and its row is set aside as superseded;
   an element that no longer publishes the section is reported as terminal
   debt. A publication run that unpublishes a record but cannot withdraw its
   media markers reports the error and leaves the same pending debt.

## The ontology contract

The engine consumes the **v7 diffusion ontology exactly as it exists** — it
never writes to `dd_ontology` and needs no migration:

| Ontology construct | Consumed as |
| --- | --- |
| `diffusion_domain / group / element[_alias]` | Element enumeration; `properties->diffusion->{type, service_name}` picks the writer + file service dir |
| `database[_alias]` / `table[_alias]` node **labels** | MariaDB database / table names — every one passes the SQL-identifier chokepoint (`^[a-z][a-z0-9_]{0,63}$` after the oracle-parity sanitize) at compile time; rdf/xml labels are XML identities and are **not** SQL-sanitized |
| `*_alias` nodes | Resolved in place at compile: alias tipo/label win, properties inherit, the consumed real branch is suppressed (institution redirection keeps working). A field of the alias replaces the inherited field of the same name. Two other fields with one column name (or a field named `section_id` / `lang` in a table) are refused at compile time, naming both |
| Field node `properties->process->ddo_map` | Compiled to a `ResolveStep` tree with parent linkage (`self` resolution, auto-from-relations fallback, `fn` variants) |
| `properties->process->parser` chains | Split at compile: **11 rewriter fns** are absorbed into plan structure (`parents`, `get_locator`, `merge_columns`, `map_section_tipo_to_name`, `publication_unix_timestamp`, `rdf_document`, truncations/filters/slices); **24 runtime fns** run as pure value transforms — see the [parser cookbook & reference](parsers.md) for every fn with in→out examples. All 35 names stay resolvable; an unknown name fails `validate` loudly |
| `exclude_column`, `varchar/length/index`, `output_format`, `empty_to_string`, `default_value`, `preserve_order` | First-class `FieldPlan` / `FieldPolicy` / `ColumnDef` concepts (including the component-class `output_format` fallback: relation-family fields default to `json`) |
| Table node `properties->global_table_maps` | Global (aggregate) tables, e.g. `numisdata701` → `numisdata876` (`map_global`): compiled to `SectionPlan.globalTables`. The global `table` node's own fields are its columns; every published row of the section is also written there, one row per language, keyed `<section_tipo>_<section_id>` (a VARCHAR sized by the node's own `section_id` field), with the provenance columns the node declares (`ref_section_id`, `ref_section_tipo`, `ref_table`, `link`) and each `columns_map` item (`source_columns` read from the source table or the automatic `section_id`/`lang`; `format: "string"` joins them with `separator`, default ` \| `). A source cell is read by its column's output format, not by its look: text is copied, listed or joined exactly as published (`[1936.50]` stays `[1936.50]`, a text `12` in a list is `"12"`), a `json` or `int` column is decoded, and a column with no format is decoded only when the cell is a JSON array or object other than numbers in brackets. Rows an earlier version wrote are corrected when the element is published again. Rows are replaced on every publication and withdrawn on unpublish, record delete and the `public_tier` reconcile. A map naming a column that exists on no carrier (the source table, or a `table_alias` of it sharing the map) refuses the element at compile; a source only an alias carries is written as NULL by the real table's rows and filled by the alias's. One global row has one writer per MariaDB database: when two elements whose databases have the same name publish the same section through different source tables mapped into the same global table name, both elements are refused at compile (the last publication would overwrite the other's columns) — give them different databases, or keep the map on one table. The writer is the source `table` NODE (its tipo), never its name: two table nodes that share a name (an alias renamed to its real table's name, two real tables with one name) are still two writers and are refused; only the same node reached by two elements (a `diffusion_element_alias` resolving to its real element's table) is one writer. A SOURCE table has one owner section: its rows are keyed `(section_id, lang)` with no section column, so two sections publishing to one table name in one database (within an element, or across elements whose databases share the name) refuse the element at compile. A table node relating several sections publishes the first one only. On an ontology that still holds such a shared table, a record delete leaves it untouched (terminal debt), the media-index rebuild leaves its markers as they are and reports it, and the `public_tier` reconcile lists it under `shared_tables` without comparing it |
| `component_publication` + ontology `is_publishable` | The publication gate — evaluated per record, **fail-closed** (any gate error ⇒ unpublish). The table-level `is_publishable` comes from the element's compiled plan and decides before the record's flag; when that plan does not compile nothing is judged by the flag alone: a pending unpublish stays pending, and the `public_tier` reconcile lists the target under `unjudgeable` without comparing it. It lists there too, and skips, a section whose ontology node stores its records in a table this version does not hold; the rest of the reconcile completes |

The admin-only `validate` action compiles an element and returns every error and
warning — the loud pre-run gate (missing `service_name`, invalid identifiers,
unknown parser fns, rewriter absorptions).

## Formats

| `type` | Writer | Target & layout | Notes |
| --- | --- | --- | --- |
| `sql` | `writers/mariadb_sql.ts` | MariaDB, one table per section; PK `(section_id, lang)`; additive-only self-evolving schema (CREATE IF NOT EXISTS → INFORMATION_SCHEMA diff → ALTER ADD) | True multi-row upserts (~200 rows, 4 MB budget); oracle-parity column typing/indexes/comments. Existing columns are never retyped: after widening a field in the ontology, `ALTER` the live column (or drop the table and re-publish). A `field_point` column is text (a point is published as text): drop a column an earlier version created as `POINT` and publish again. A value the column refuses (strict mode: too long, out of range, wrong type) stops the run as `diffusion.value_rejected`, naming table, column, `section_id` and lang; when the text is longer than its column type holds, also its size, the limit and the type to use. Each run also writes row 1 of a `publication_schema` table (`id`, `data` JSON), which the publication APIs read for `resolve_inverse_relations=true`. The row holds the element's `properties.diffusion.publication_schema` (field → table maps; the v6 top-level spelling is read when the nested one is absent) a `dd_relations` map from each section to the table the run writes it to, and a `column_formats` map from each table and column to `json` or `text`, by the field's `output_format`, which the Publication API v2 decodes cells by (a field with no `output_format` that publishes a structured value is left out, and the API then goes by the look of the cell). The ontology's own `dd_relations` entries win. The run's map is merged over the stored row, key by key, so elements sharing a database and v6 field maps are kept; an entry no element declares any more stays until the row is deleted |
| `socrata` | alias of `sql` | — | Dormant, as in the old engine |
| `csv` | `writers/csv.ts` | `<media>/csv/<db-or-service>/<table>.csv` | RFC 4180, streamed, header = plan column order |
| `json` | `writers/json.ts` | `<media>/json/…/<table>.ndjson` + `.meta.json` sidecar | One JSON object per row line |
| `markdown` | `writers/markdown.ts` | `<media>/markdown/<service>/<st>_<id>.md` (+ zip) | Same name grammar as the delete path, byte-pinned |
| `rdf` | `writers/rdf.ts` | `<media>/rdf/<service>/<sanitized rdfName_st_id>.rdf` + merged + zip | EasyRdf envelope pinned against a file published by the previous engine; `xml:lang` literals |
| `xml` | `writers/xml.ts` | `<media>/xml/<service>/<st>_<id>.xml` + merged + zip | Matches the previous engine's `render_dom` output shape. A translated value has one child per language, named by its ISO 639-1 code (`es`), or by the whole Dédalo code when the language has none or shares it with another (`lg-vlca`) |

Adding a community format = one ontology `type` string + one registered writer
(`writers/registry.ts`); an unknown type throws a named error.

All file artifacts are written temp-then-rename (atomic), zips are deterministic
(zeroed timestamps; a duplicate entry name or an empty archive is refused), the
merged documents and zips are built **streamed** — one file in memory at a time,
whatever the publication's size — and **no wall-clock leaks into content** —
who/when lives in the dd1758 ledger, and determinism plus the run ledger is what
makes crash-resume byte-equivalent.

## Durability & the job queue

Job state lives in three TS-owned Postgres tables (`dedalo_ts_diffusion_jobs`,
`dedalo_ts_diffusion_job_events`, `dedalo_ts_diffusion_job_ledger` — the run
ledger of each job, cleared when it completes; the deliberate, documented
exception to the
"no bespoke tables" convention: a queue is high-churn infrastructure, while
dd1758 remains the *user-facing* publication ledger).

- **States:** `queued → running → completed | failed | cancelled`, plus
  `interrupted → queued` (sweeper re-queue, ≤ `max_attempts`).
- **Lease:** a row can be claimed more than once, so ownership is checked, not
  assumed. The lease is `(job_id, attempt)`: the claim stamps `attempt`, the
  scheduler passes it to the runner as `--epoch`, and every write the runner
  makes is fenced on it — a runner whose row was taken from it writes nothing
  and aborts. `attempt` only ever moves forward; an admin requeue grants a fresh
  retry budget by raising `max_attempts`, never by resetting the counter.
- **Identity:** the server-generated `job_id` UUID is the internal capability;
  the client's deterministic label
  (`process_diffusion_{user}_{element}_{section}`) is the **client-facing**
  `process_id`, built by the server (a `diffuse` that sends another one is refused)
  — authorization is by owner (or admin), never by id knowledge. The maintenance
  panel cancels one row by its `job_id`.
- **Checkpoint:** `{v: 2, cursor, run_started_at, processed, batch_seq,
  writer}` committed with every batch, together with the batch's run-ledger
  events. `run_started_at` is captured once and reused on resume, so the
  `publication_unix_timestamp` system field is stable across crashes. A
  checkpoint from before the run ledger (no `v: 2`) restarts the run.
- **Target fence:** a publication target (a MariaDB database, a files
  directory) is written by one unit at a time — runs, record deletes, ghost
  unpublishes and the lang sweep take the same lock. A runner whose lease was
  taken while it waited for the target writes nothing; a runner in the middle
  of a batch is never swept. A long step — an `ALTER` adding a column to a
  large published table, a lang sweep — keeps its lock for as long as it runs
  (a timer keepalive on its connection); only a frozen process loses it, after
  5 minutes. A record delete never waits for a busy target: the unpublish stays
  pending in dd1758 and a retry drain (the next run's start, the `retry_pending_deletions`
  action, the maintenance panel's retry) pays it, waiting for the run's batch.
- **Cancel:** queued jobs finalize immediately; running jobs honor the flag
  between batches; committed work stays, and **no consolidated archive** is
  written from a cancelled run (a requeue resumes it and consolidates the whole
  run).
- **Progress transport:** SSE streams poll the job row (the old engine's exact
  wire: `data:\n{json}` padded to 16 KB, 2 s heartbeat, `X-Accel-Buffering: no`);
  any server instance can stream any runner's progress.

Measured throughput (dev hardware, real 62-column `coins` plan, publication
gates + cross-section chains included): **≈226 records/s** single-runner —
against the old architecture's floor of one full API round-trip per record
(chunk size 1, ≤5 records/s).

## Security chokepoints

1. Single dispatch surface: session auth, CSRF, class/action allowlist — there
   is no separate publicly-proxied diffusion socket and no internal-token
   header.
2. `diffuse`/`get_diffusion_info` require read permission on the source section
   (server-enforced); `validate` and `rebuild_media_index` are admin-only.
3. Status/cancel/list are **owner-scoped** (admins see all) — stronger than the
   old engine, which accepted any authenticated cookie for any process id.
4. Ontology labels → SQL identifiers pass one strict chokepoint at compile time;
   backtick-escaping applies everywhere regardless; values are always
   parameterized.
5. The job spec stores only the **sanitized** SQO — a replay can never smuggle
   server-only keys.
6. Publication gate fail-closed; media markers fail closed (a marker failure
   never fails a run, and markers only ever widen access when present).

## Client compatibility

The copied `tool_diffusion` client works with **zero edits**. The full action
set it calls is served natively. Every non-stream action answers envelope v2
(`{ ok: true, request_id, data }`, or `{ ok: false, request_id, error }` with the
registry's HTTP status — see [dd_diffusion_api](../api/classes/dd_diffusion_api.md));
the shapes below are the `data` payload.

| Action | Behavior |
| --- | --- |
| `diffuse` | Enqueue-or-attach + SSE stream |
| `get_process_status` | Reconnect stream by client process label (poll rate honored, `:\n` heartbeat, pinned not-found chunk) |
| `list_processes` | `data: { processes: progress_data[] }`, 24 h window — the reconnect-by-label predicate **actually works** (the old engine only ever exposed its internal UUID, so the client's reconnect could never match) |
| — every follow stream | `diffuse`, `get_process_status` and `follow_queue` end after 15 minutes with a final frame carrying `reconnect: true` (for a job: its last state, `is_running: true`; reopen `get_process_status` for the same label). A user holds at most 4 of them open at once; past that a new one is refused `diffusion.too_many_streams` {limit} (429, retryable), and for `diffuse` nothing is queued. |
| `cancel_process` | `data: { cancelled, message }` — owner-scoped; a cancel that finds nothing is not a failure (`cancelled: false`); a malformed id is refused as `diffusion.invalid_process_id` |
| `get_diffusion_info` | Panel descriptors from the virtual tree, with a real per-target-database `connection_status` (`{ ok, message }`, plus `code` when `ok` is `false`; `null` for non-MariaDB formats — WC-065). This object lives inside `data`; it is not the response envelope |
| `get_engine_advisory` | Native subsystem health (there is no separate engine process to be "down") |
| `retry_pending_deletions` | Native dd1758 pending-unpublish retry |
| `validate` | Admin plan validation |
| `rebuild_media_index` | Media-marker resync (admin) |

## Configuration

All keys live in `../private/.env` (see [config](../administration/configuration/index.md)):

| Key | Default | Meaning |
| --- | --- | --- |
| `DEDALO_DIFFUSION_DOMAIN` | — | The dd1190 domain the virtual tree/plans are built for |
| `DEDALO_DIFFUSION_RESOLVE_LEVELS` | `2` | Breadth-first linked-record publishing budget |
| `DEDALO_DIFFUSION_LANGS` | the project languages | Output languages (the ladder's row set), first entry = main language. **Derived** from `DEDALO_PROJECTS_DEFAULT_LANGS` verbatim when unset or empty; set it only to publish a subset. Accepts a JSON array or a comma-separated list. Every entry must be a `lg-xxx` code (never the `all` sentinel) and must be one of the project languages — otherwise the value is reported at boot and the publication plan is REFUSED rather than publishing empty renditions |
| `DEDALO_DIFFUSION_DB_SOCKET` / `_DB_HOST` / `_DB_PORT` / `_DB_USER` / `_DB_PASSWORD` | socket `/tmp/mysql.sock` | MariaDB target access (never reuses the old engine's `DB_*` keys — both must coexist during transition). Target databases are **pre-created**; a missing one is a loud config error, never auto-created |
| `DEDALO_DIFFUSION_MAX_RUNNERS` | `2` | Concurrent runner processes |
| `DEDALO_DIFFUSION_ACTIVE_JOBS_PER_USER` | `10` | Publication jobs one user may have waiting or running, at least 1. Past it `diffuse` is refused with `diffusion.too_many_user_jobs` {limit} (429) |
| `DEDALO_DIFFUSION_ACTIVE_JOBS_TOTAL` | `100` | The same for all users together: `diffusion.too_many_jobs`. Requeuing a job from the maintenance panel is held to both limits; record deletes, pending withdrawals and the recovery of a lost run to neither |
| `DEDALO_DIFFUSION_NATIVE` | `true` | Emits no `DEDALO_DIFFUSION_API_URL` in the environment payload, so the client calls the main API and this server answers. Set to `false` ONLY on a deployment that still runs the external service behind a route of its own — this server serves no `/dedalo/diffusion/api/v1/`, so with the flag off the tool 404s (WC-003). Defaulted to `true` on 2026-07-29; it was previously unset-meaning-`false` |
| `DEDALO_DIFFUSION_NATIVE_ELEMENTS` | unset | **Cutover lever 2**: the element tipos allowed to publish natively — a JSON array or a comma-separated list, or the single value `all`; un-routed elements refuse loudly (never both engines on one element+section) |
| `DEDALO_DIFFUSION_FILES_ROOT` | media path | File-writer root override (tests) |

## Migrating from an older Dédalo installation

Coming from an older Dédalo installation that published through the legacy
external diffusion service? Migration is operational, not structural — the
diffusion ontology, the client tool and the published artifacts are unchanged,
and during the transition both publishers coexist safely on the same MariaDB
**for different elements** (idempotent upserts, additive schema):

1. Pilot: set `DEDALO_DIFFUSION_NATIVE_ELEMENTS` to a short list of element
   tipos; spot-check published rows. To keep the client on the external service
   while you pilot, set `DEDALO_DIFFUSION_NATIVE=false` — it is `true` by
   default, so this step is now an explicit opt-out.
2. Flip: remove that `DEDALO_DIFFUSION_NATIVE=false` (or set it `true`) — the
   byte-identical client lands on the native actions; browser-smoke the tool
   panel. **Then remove `DEDALO_DIFFUSION_NATIVE_ELEMENTS` too** (or set it to
   `all`) and restart: while the pilot list is set, every element outside it is
   refused with `engine.uncovered_scope`. Check that an element that was not on
   the list publishes *before* you go to step 3, because after it no other service
   can publish it.
3. Remove the `/dedalo/diffusion/api/v1` proxy route,
   `DEDALO_DIFFUSION_SOCKET_PATH` and `DEDALO_DIFFUSION_INTERNAL_TOKEN` (RETIRED at the 2026-07-11 cutover — the keys are unread; the native seams are the only transport),
   then decommission the old service.

## Technical reference

**Module map** (`src/diffusion/`):

```
plan/       virtual_tree.ts  compile.ts  cache.ts  types.ts  identifier.ts
resolve/    selection.ts  resolver.ts  rewriters.ts  transform.ts
            default_value.ts  record_ir.ts  ddo_fns.ts
export/     atoms.ts  compile_columns.ts  grid.ts  index.ts  ndjson_stream.ts
parsers/    registry.ts  parser_{text,date,helper,locator,misc}.ts  item_bridge.ts
project/    lang_ladder.ts
writers/    types.ts  registry.ts  mariadb_sql.ts  files.ts
            csv.ts  json.ts  markdown.ts  rdf.ts  xml.ts
targets/    mariadb/{db,sql_generator,delete_record}.ts   ← the MariaDB importer
            mediastore/media_index.ts   ← the native media-marker writer
jobs/       schema.ts  queue.ts  scheduler.ts  sse.ts
api/        actions.ts  info.ts
runner.ts   the data-plane process entry
```

Boundary rules (mechanically enforced by `test/unit/diffusion_boundaries.test.ts`):
Postgres only via `src/core/db/`; MariaDB only inside `src/diffusion/targets/mariadb/`;
`src/core/**` never imports `src/diffusion/**` (registration seams instead —
the native delete executor and the plan-cache invalidation hook).

**Test gates** (228 tests, 16 suites — `bun test test/unit/diffusion_* test/integration/diffusion_*`):

| Gate | What it pins |
| --- | --- |
| `diffusion_sse` + `test/parity/fixtures/diffusion/pinned.ts` | The verbatim client wire (chunk framing, progress_data shape, cancel messages) |
| `diffusion_jobs` / `diffusion_actions` | Queue lifecycle; real runner spawn → SSE → reconnect → cancel → SIGKILL → sweep → requeue |
| `diffusion_plan_compile` | Real-domain compilation (37 sections / 961 fields), alias semantics, loud failures |
| `diffusion_parsers` | 84 oracle-mined parser cases + classification completeness |
| `diffusion_datum_replay` | **Frozen-fixture parity**: the old engine's golden datum → identical processed tables through the production transform+ladder |
| `diffusion_resolver` | Real-DB end-to-end record resolution, gate variants, frontier levels, determinism |
| `diffusion_mariadb` / `diffusion_file_writers` / `diffusion_rdfxml_writers` | Live-target writer behavior; file grammars byte-pinned against the delete path and real files published by the previous engine |
| `diffusion_publish_e2e` | The keystone: real plan → real matrix → scratch tables; oracle spot-check vs old-engine-published rows (53 matching cells / 8 differing, every diff hard-asserted); **interrupted-resume byte-equivalence** |

## Extending the engine: custom fns

The ontology names behaviors; the engine implements them — an ontology can
never inject code, only *demand* it. When an ontology references a fn the
engine does not know, nothing silently breaks: a **parser** fn fails plan
compilation (surfaced by `validate`, naming the field and fn, before any run);
a **ddo** fn becomes a per-field collected error in the run report while the
rest of the publication proceeds. That fail-loud contract is the designed path
for needs that cannot be known in advance.

Implementing a new fn is one registered function plus tests:

- **Parser fns** (`properties->process->parser[].fn`) — pure value transforms,
  `(values: ValueIR[], options, ctx) => ValueIR[]`, no I/O ever. Add the
  function in the matching `src/diffusion/parsers/parser_*.ts` family file and
  one entry in `parsers/registry.ts` (`PARSER_CLASSIFICATION` +
  `RUNTIME_PARSERS`). Chaining, `${id}` handles, per-lang grouping and
  projection compose around it automatically. See the
  [parser cookbook](parsers.md).
- **ddo fns** (`ddo_map[].fn`) — component-resolution variants that may need
  data access. They live in `src/diffusion/resolve/` (dispatch in
  `resolver.ts`, implementations in `ddo_fns.ts`) where batched matrix reads,
  the relations engine and the per-run caches are available. Examples:
  `parse_tag_to_html` (text-tag → publication HTML), `get_geojson_data`
  (geo-tag ↔ geolocation pairing) and its flat `get_geolocation_data`
  variant, `get_diffusion_iconography` (nested iconography portals: the `fn` goes on
  the portal, and the one step below it in the `ddo_map` is the component of
  the linked section that holds the terms; the terms of one linked record are
  joined with `, ` and the records with ` | `, and each term without a
  translation falls back to another language by itself; when that step is
  missing, is not the only one, or belongs to none of the sections that the
  record links, the field fails with an error that says so, and the record is
  published with that field empty. When a record links several sections and the
  step belongs to only some of them, the field does **not** fail: it publishes the
  terms of those, the records of the other sections add nothing, and only the
  server log says so, once a run for each section: `iconography_scene_foreign`),
  `map_target_section_tipo` (a hierarchy's target section → the table name the
  element publishes it under, e.g. `hierarchy83` reading `hierarchy53`) — each
  gated against the values the previous engine published.

Three ddo fns read `options` from their `ddo_map` entry. A value outside the list is refused at
compile time:

| fn | Option | Values |
| --- | --- | --- |
| `get_geolocation_data` | `geometry` | `"point"` (default): a line or an area publishes one representative point. `"coordinates"`: every shape publishes the first two members of its stored coordinates as `lon` and `lat`, so an area gives its outer ring and `null`. |
| `parse_tag_to_html` | `attribute_quotes` | `"encoded"` (default): `'` inside a tag attribute is written `&#039;`. `"raw"`: it is written as itself; every other special character stays encoded. |
| `parse_tag_to_html` | `entities` | `"decoded"` (default): `&nbsp;` is published as its character. `"stored"`: entities are published as written. |
| `get_geojson_data` | `point_fallback` | `"publish"` (default): a place with no drawn shape publishes its latitude and longitude. `"omit"`: it publishes nothing. |

`get_plain_text` takes no options: it publishes a text without its HTML tags and editor marks.

An editor mark that names a record keeps its address only when that record is published and the user
who publishes can read it. This also holds for a mark written with entities, such as
`&#91;person-…&#93;`: its address is left out and the rest of the text stays as stored.

### The levels of a path

A column that crosses several links takes its groups and its records from the first one. In a
`ddo_map` entry, `level` gives that role to another link:

| `level` | Each record of that link is |
| --- | --- |
| `"group"` | one group: a JSON column publishes `["12"] \| ["15","16"]`; a text column joins the groups with the `groups_separator` of its parser |
| `"record"` | one record for `parser_helper::merge` |

A related-records component also accepts `calculated_references`: the relations that other records
declare are published after the stored ones, in the language of the row (`"row_language"`) or always
in the main language (`"main_language"`). The second also applies to their terms and section labels.
A text with no value in the main language publishes its value without language or, failing that, the
first translation it has.

### Field policies

`untranslated: "empty"` in `process` leaves a column empty in the languages its text is not
translated to. By default the main language is published there. A `merge_columns` column over such a
column takes nothing from it in those languages, and is empty when its other sources are empty too.

The field policy `filter_unpublishable` leaves out linked records that are not published, parents
and children included. References read through a relation index are always kept.
Without it, a published record still names the unpublished records it links to, such as the authors
of a book. A linked record that is itself not published never names anyone.

Every fn ships with the engine (the ontology stays pure data — a deliberate
security line); the registries are the single place to touch.

!!! warning "Honest ledger — known gaps"
    - One niche fn variant remains unported and fails **loudly per field** (the
      column falls to its policy default): the typology-based `parents`
      truncation options. No use in the reference domain; the extension seam
      above is its landing path.
    - SQL-target **media publication markers** are now written natively by
      `src/diffusion/targets/mediastore/media_index.ts` — the single writer of
      the filesystem marker allowlist, mirroring row existence in the target
      MariaDB tables (wired into `writers/mariadb_sql.ts` and
      `targets/mariadb/delete_record.ts`). The old marker-store dependency is
      retired (S2-31/DEC-19 cutover).
    - rdf publishes each record's RDF graph: subject IRIs from the
      publication-services base IRIs (dd1010) of the entity that
      `DEDALO_ENTITY_ID` names, namespaces from the element's
      `properties.diffusion.xmlns`. An element whose definition is incomplete
      (no `service_type`, a class without `entity_publication_uri`, an
      undeclared prefix) is refused at compile time with every cause named; a
      record whose base IRI does not resolve is not written, its previous
      file is removed, and the run report names it. A linked record is
      inlined only when the user who started the publication may read it. In a relation_list step, `config` accepts
      `section_filter` (the sections of the linking records) and
      `component_filter` (the components that make the link), each a non-empty
      list of tipos; any other key, or a `config` on another model, is refused at
      compile time with its cause. The same two keys, and `service_filter`, can be
      written on the step itself: see
      [Choosing the linking records](diffusion_data_flow.md#choosing-the-linking-records-of-a-property).
    - File-run `diffusion_data` lists the merged + zip links (not yet one link
      per record).
    - `tool_export` record resolution now RIDES the shared engine
      (`src/diffusion/export/`: the ar_ddo_to_export plan front-end + the
      resolver's atom-level entry point `resolveRecordAtoms`); the NDJSON
      grid protocol and projection stay export-specific and byte-identical
      (keystone `test/unit/diffusion_export_unified.test.ts`).
      The unified engine is the only implementation: the legacy in-tool
      walker and its kill-switch were removed.
