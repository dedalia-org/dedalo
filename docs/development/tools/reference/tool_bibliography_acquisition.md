# tool_bibliography_acquisition

Harvests journal article metadata from an OJS journal, over OAI-PMH, via a pasted URL into Publication
(`rsc205`) records, with an operator review step before anything is written, Series/Author
resolution, a per-language abstract, and best-effort PDF import.

## What it does / why & when to use it

`tool_bibliography_acquisition` is a three-action, preview-then-commit acquisition tool:
`preview_url` harvests one bounded set of articles from a journal URL via OAI-PMH (nothing written
yet); `preview_html` does the same against content the operator's own browser already fetched, for a
source that blocks automated retrieval; `commit_publications` creates one `rsc205` record per kept
publication, resolving/linking its Series (`rsc212`) and Authors (`rsc197`), and importing its PDF
when one can be found.

Use it to bulk-ingest a journal's articles — typically one issue's worth per run — from an OJS
journal (the article ids are built in the OJS form), reviewed and curated before any
record is created. For numismatic auction lots instead of journal articles, the sibling tool is
[tool_numisdata_acquisition](tool_numisdata_acquisition.md) — same shape, different domain, no
shared code.

Key behaviours to know:

- **Nothing is written until Confirm.** `preview_url`/`preview_html` only fetch and parse; the
  operator curates the checklist client-side, and only `commit_publications` creates records.
- **A publication already imported is skipped, not duplicated.** `commit_publications` matches each
  publication by a short, host-qualified form of its OAI identifier under a per-key advisory lock
  before creating it; re-committing the same batch reports the pre-existing `section_id` with
  `skipped: true` and attempts nothing else for it but its PDF, when it had none.
- **This is one bounded set of articles per run, never a whole journal's history.** The pasted URL
  either names a single article, or is scanned for the real article links it carries (capped at 200
  found; `commit_publications` separately caps at 200 kept per batch) — the same "one auction's
  lots, not the auction house's history" scoping the numismatic tool uses.
- **Both fetch actions are gated `permission: 'targets'`, not `'section'`**, on a fixed target
  (`{section_tipo: 'rsc205'}`) regardless of what `options.section_tipo` the client sends — the
  handler always parses against `rsc205`, so gating on the client's own field would let any user who
  can read *any* section trigger a live outbound fetch.
- **`commit_publications` runs in the background and honors the cancel signal.** It checks
  `context.signal?.aborted` at the top of each publication's loop iteration and **breaks** (not
  throws) — the response's `stopped: true` plus `publications_total` lets the client report
  "stopped after N of M" rather than silently truncating.
- **A commit is ONE revertable bulk run.** Every create and save of every publication (and of the
  Series and authors it creates) carries one `bulk_process_id`, so the run is listed and undone as
  a whole through `tool_time_machine`'s `bulk_revert_process` (see
  [Time Machine](../../../core/system/tm_record.md#the-bulk-undo-log)). The `dd800` bulk-process
  record is minted at the batch's **first write** (`withRunMintedOnFirstWrite` +
  `createBulkProcessRecord`): a re-commit whose every publication is already imported writes
  nothing and answers `data.bulk_process_id: null`, leaving no empty run behind.

## How it works

### Server

`tools/tool_bibliography_acquisition/server/index.ts` declares three API actions:

1. **`preview_url(context)`.** Reads `options.url`, matches it against the registered `ojs-oai`
   adapter (refusing with `request.invalid_options` if it isn't an OAI-PMH-capable URL), and calls
   `adapter.acquire(url, onProgress)` — `acquireArticleSet` either resolves a single article
   directly or scans a listing page for real `article/view/<id>` links (a bare `/oai` address, which
   holds none, is refused by name; capped at `MAX_ARTICLES`,
   200, reporting the rest as `truncatedBy`), then fetches each article's own OAI-PMH `GetRecord`
   individually (reporting one `{article_id, error}` per failed article into `failures` — `error` is
   the whole error wire body, never a flattened message — rather than sinking the whole batch: one
   flaky host response does not cost the articles already resolved). The first page's
   series info is parsed with `adapter.parseSeries`; every page's publications are parsed with
   `adapter.parsePublications`. A read-only `findExistingSeries` lookup (byte-exact name match) lets the
   review screen show "will link" vs "will create" before the operator commits to anything. Returns
   `{series, publications, series_status, article_failures, publications_truncated_by}`.
   Both previews return at most `MAX_PUBLICATIONS` (200 — what one `commit_publications` batch
   accepts) publications; the rest are counted into `publications_truncated_by` (for `preview_url`,
   added to the listing's own article truncation).
2. **`preview_html(context)`.** The fallback for a source that blocks automated retrieval (confirmed
   live: some OJS journal landing pages sit behind a Cloudflare challenge that returns a plain HTTP
   200, not a status code this tool's own fetch logic can key off). Takes `options.url` **and**
   `options.html` — content the operator's own browser already retrieved: an OAI-PMH response
   (`isOaiPmhDocument`; anything else, an HTML page included, is refused by name), parsed in memory and never written to disk. Single-page only (no live fetch here to drive
   `resumptionToken` pagination): when the document's `resumptionToken` has text, the answer carries
   it as `next_page_token` and the review screen tells the operator how to save the next page. Still validates the URL is `https://` even though nothing is
   fetched, and runs the same `findExistingSeries` lookup as `preview_url`. Bounded like the coin
   tool's: an `html` over `MAX_PREVIEW_HTML_BYTES` (20 MiB, UTF-8 — what `preview_url` would fetch
   at most) is refused with `request.invalid_options` before any parsing; the page is then
   weighed as it is parsed (see *Page weight bounds* below).
3. **`commit_publications(context)`.** Reads `options.publications` (the curated array from a
   preview response, capped at `MAX_PUBLICATIONS` — 200, mirroring `acquireArticleSet`'s own
   `MAX_ARTICLES` — refusing a larger batch outright rather than silently trimming a write action).
   For each kept publication, `commitOnePublication`:
   - derives a short dedup identifier (`shortPublicationCode`) from the OAI `<identifier>` — the
     local id alone is not unique across independently-hosted OJS installs that happen to share the
     same default repository id, so it's prefixed with the landing page's own hostname instead;
   - checks for an existing `rsc205` record with that Code **before** opening any transaction (the
     common, no-conflict path), then, inside one transaction, claims the Code
     (`claimPublicationCode`, `server/lib/domain/publication_claim.ts`: the importers' own claim
     door, `lockCodeClaim` over `claimSpellings` — the value-claim lock on
     `('rsc205', 'rsc137', <trimmed code>)` tool_import_marc21 and tool_import_zotero take for
     their identifiers) and re-checks under it
     before creating — so two concurrent commits of the same article, or a commit and a concurrent
     import that carries the same Code, can't both miss the lookup and both create it;
   - on create, writes the record's scalar fields (Code, Title, Pages, Publisher, Series number
     and issue, both read by `parseDcSourceCitation` from whole-word labels, landing-page URL as a `component_iri` `{id, iri, title}` tuple, a semicolon-joined author-name
     text field, the publication date as a `component_date` `start`-only write holding only the
     parts the source gives), links the
     Bibliographic-typology and Standard-number-type fields to **fixed, pre-known thesaurus terms**
     (never a dynamic lookup — "journal article" and "ISSN" are the only ones this tool ever
     recognizes) when the source's `dc:type`/ISSN values match, and writes the **Abstract** once per
     language variant the source actually carries (see below);
   - **before** that transaction, resolves what the links need: the Series (`findOrCreateSeries`,
     cached per batch by name, locked and re-checked before creating — the lock is
     `claimSeriesName`, the importers' `lockRecordName` on `('rsc212', 'rsc214', <trimmed name>)`,
     the same lock a Zotero import takes when its `container-title` names that Series, so an
     acquisition and a concurrent import cannot both create it), each Author as a Person (`findOrCreatePerson`, cached per batch by
     `(surname, given name)`) — each find-or-create in its own locked transaction, returning ids —
     and the PDF URL (`pdfUrlForPublication`, which may fetch the landing page; a network fetch
     never holds a transaction open);
   - **inside** the birth transaction, after the scalar fields, links the Series and the Authors
     and writes the resolved PDF URL into the PDF-URI field (even if the byte download later
     fails). Nothing is written to the new record after that transaction commits, so a curator's
     edit can never be replaced by a late link write; a failed link write rolls the whole
     publication back and is reported as the item's `error`;
   - after commit, the only remaining step: best-effort imports the PDF bytes
     (`importDocumentForPublication` — see below), a media ingest that writes files a rollback
     could not undo. One batch downloads at most `MAX_BATCH_PDFS` (50) files or
     `MAX_BATCH_PDF_BYTES` (200 MB); past that the line's `document_error` is
     `tool.unsupported_target` with `details.reason_key` `pdf_budget_spent`, or `pdf_not_reached` in a
     run stopped before it. **A publication already imported** is skipped but for
     its PDF (`missingDocument`): while the record's document is empty, a re-run fetches it, through
     the write door and under the re-run's own bulk id. Those are asked for last, after every
     publication of the batch is written.

   The Series/Author resolution and the PDF steps are independently best-effort: each error is
   captured into the per-publication result (`series_error`/`author_errors`/`document_error`, each
   a report issue, `errorBody(error)`: a registered body plus the `request_id` of its log line, never a raw exception's text)
   and the record is born without that link. A Series or Person created for a publication whose
   birth transaction then rolls back stays — a complete find-or-create record the next import
   reuses. The per-publication loop
   checks `context.signal?.aborted` at its top and breaks (setting `stopped: true`) rather than
   throwing. A Stop while a publication's authors are being resolved also ends the batch, **before**
   that publication's birth transaction: it is not in `results`, no record or Code is left, and the
   next import commits it whole. The loop has no time limit: a full
   batch of `MAX_PUBLICATIONS` runs to its end, one publication at a time at the journal's own pace.
   Returns `{results, stopped, publications_total, bulk_process_id}`.

**The Abstract field (`rsc221`, a `component_text_area` — stores HTML).** Writing plain scraped text
into it would make e.g. `"p < 0.05 &"` invalid markup the moment the record is opened, so every
abstract write goes through `textAsParagraph` (`src/core/tools/import_code_lookup.ts` — the same
escape-and-wrap helper every other HTML-component writer in this codebase uses). Each language
variant the source carries (`abstractVariants`, one `{lang, text}` per `xml:lang`-tagged
`dc:description`) is written into **its own** data-lang slot rather than merged into whichever
variant happened to be English-preferred. `planAbstractLangs`
(`server/lib/domain/abstract_langs.ts`, pure) plans the slots against the install's own data
languages — `dataLangTags()` (`src/core/tools/data_lang_tags.ts`): each installed language with its
ISO 639-1 code, or its three-letter code when it has none — the same `{data, current}` shape `tool_import_rdf` plans with. A
region tag (`es-ES`, `en_US`) is normalised to its primary subtag; a 3-letter ISO 639-2/T code
(`spa`) matches the installed `lg-<code>` directly. A variant whose language is unmappable or not
installed is **skipped** (`language_not_installed`), and a second variant for an already-taken slot
is skipped too (`duplicate_language`, the first wins); an untagged variant goes to the request data
lang only when no tagged variant took it. Skips are reported per publication in `abstract_skipped`
— the publication itself is still committed (a write in an undeclared language would be refused by
`saveComponentData` and roll the whole publication's transaction back).

**The PDF step (`importDocumentForPublication`).** OAI-PMH's `oai_dc` metadata prefix never carries
a direct PDF link, so when the publication doesn't already have one, `resolvePublicationPdfUrl`
calls the adapter's own `resolvePdfUrl(landingPageUrl)` — a two-hop scrape (landing page → PDF galley
view page → the real file URL) specific to OJS. That resolve step is itself best-effort (a blocked or
unreachable landing page, or simply no PDF galley on it, both land on `{url: null}`, never thrown
past this point); the byte download is a normal `harvestFetch` (`hosts: 'public'`, https-only,
`application/pdf` content-type check, 50 MB cap) staged and written directly onto the Publication
record's own `rsc209` field — no separate resource record or crop step, unlike the numismatic tool's
obverse/reverse image split.

Shared helpers worth knowing: `writeField`/`writeIriField`/`writeDateField` are thin wrappers over
`saveComponentData` for a scalar, an iri-tuple, or a date-range-with-only-`start` write respectively,
each throwing `record.save_failed` (never silently discarding a refusal) when the save itself fails.
`acquireDedupLock(key)` is a transaction-scoped `pg_advisory_xact_lock(hashtext(key))` — the same
primitive as the engine's own node lock, just keyed on a find-or-create dedup key since the record
doesn't exist yet when the race happens; it must run inside `withTransaction`, releasing at
commit/rollback. `foldNameForLock(name)` NFD-decomposes a name, lowercases it, and strips the Unicode
combining-diacritical-marks block (U+0300–U+036F) by code point — the SAME equivalence class
Postgres's own `f_unaccent` gives the engine's `==` search operator — so e.g. "Martín" and "Martin"
take the SAME lock instead of two different ones that would otherwise both miss the lookup and both
create a Person (People only: no importer creates `rsc197` records, so that key has no second door;
the Series lock is the importers' name lock, above). `findExistingSeries` and `findExistingPerson` additionally never trust the loose accent-insensitive
search alone: they widen the candidate window past 1 (`LOOKALIKE_WINDOW`, 10) and compare every
stored item of each candidate's name (surname/given name) **byte-exact** (trimmed) before accepting a
match, so two genuinely different series or people who happen to share an accent-folded name are
never silently merged. When the name component's data column cannot be resolved the lookup is
treated as no match — an uncompared row is never trusted. Every dedup/existence
lookup (`findExistingPublication`, `findExistingSeries`, `findExistingPerson`) runs through
`buildSearchSql` with `{principal: context.principal}` — never a hand-written SQL `WHERE` — so it
only ever sees records the caller can actually read.

### Client

`tools/tool_bibliography_acquisition/js/` wires the standard tool lifecycle through `tool_common`;
no `ddo_map` is registered, so `build()` resolves a single synthetic instance — the tool only needs
`self.section_tipo`. It opens as a **modal** (`register.json`'s `properties.open_as: "modal"`, not a
separate window like the import tools).

`get_content_data` (`render_tool_bibliography_acquisition.js`) builds a URL input + Preview button,
an HTML/XML-file upload fallback (read client-side via `FileReader`, never written to disk), and a
result container. Clicking **Preview**:

- with no uploaded file, dispatches `preview_url` as a background job and drives it through
  `stream_background_job` — `data_manager.request_stream` + `render_stream` against
  `dd_utils_api`/`get_process_status`, rendering live progress text until the terminal frame. When
  the stream ends WITHOUT a terminal frame (connection cut) or cannot be opened, it settles as
  *status lost*: it states the job may still be running (with its `pid`), keeps the action button
  disabled (a second click would start a duplicate job), and offers **Check again**, which reopens
  `get_process_status` for the SAME `pid` — the server always ends a job's stream with a terminal
  frame, a vanished or interrupted job included. A stream that stays SILENT (half-open body, or a fetch
  that never connects) counts as lost too: a watchdog ends it after 15 s without a frame (the server
  sends one every second while a job runs) and adds an idle line. When the DISPATCH itself does not
  confirm whether the job started — `error_dispatch.outcome_unknown(api_error)`: any `client.*`
  transport failure, `idempotency.in_progress` / `outcome_unknown` / `replay_unavailable`, or a
  non-`ApiError` — the button stays disabled and **Check my jobs** reads `get_activity`, listing only
  this action's jobs (job id grammar `<tool>_<action>_u<user>_<instance>_<counter>`); **Show this job** follows one
  by its `pfile`, and an explicit re-enable is offered only when none is running or queued. A real
  refusal re-enables as before. While busy, the action buttons carry `disabled` (not only the
  `.loading` class), so the keyboard cannot fire them;
- with an uploaded file, calls `preview_html` as a **plain** (non-backgrounded) request instead —
  nothing is fetched over the network, so there's no job to stream.

A successful preview renders `build_review`: a truncation notice (when more articles were found than
the 200 cap kept), a per-article failure list (one line per article whose metadata could not be
fetched, rendering each error body's label/message), the
Series status line ("will link"/"will create" — no client-side picker here, unlike the numismatic
tool's Company resolution; Series/Author resolution is fully automatic server-side). Below that, a
checklist (`build_publication_row` per publication, checked by default, labeled with title, authors,
date and pages) with a selection toolbar: *Select all*/*Deselect all*, an include/exclude keyword
filter against the title and authors, and an include/exclude **year range** `[from, to]` (parsed from
each publication's date). Clicking **Confirm import** gathers the checked publications, dispatches
`commit_publications` the same way `preview_url` does (background job + stream), and renders one
summary line per result — fields written, the Series/Authors/PDF bits (each reading `.message` off
the error-body shape), or the skipped/failed cases.

## Actions & options

`apiActions` is declaratively gated per action.
`backgroundRunnable = ['preview_url', 'commit_publications']` — `preview_html` is a plain synchronous
action (no network fetch to justify a job). `backgroundLanes = { preview_url: 'maintenance',
commit_publications: 'media' }` (`commit_publications` spends the media budget downloading PDFs).
`isAvailable` scopes the tool to `sectionTipo === 'rsc205'` or `'rsc3'` (the virtual section's
possibly-resolved real tipo).

| Action | Permission gate | Key options it reads | Returns |
| --- | --- | --- | --- |
| `preview_url` | declarative `permission: 'targets', minLevel: 1` on the fixed target `{section_tipo: 'rsc205'}` (never the client's own `options.section_tipo`) | `url` (required) | `{series, publications, series_status, article_failures, publications_truncated_by}` |
| `preview_html` | same fixed-target gate, `minLevel: 1` | `url`, `html` (both required) | same shape as `preview_url` without `article_failures`; plus `next_page_token` when the file is one page of a longer list |
| `commit_publications` | declarative `permission: 'targets', minLevel: 2` on `rsc205` + every component it writes (Code/Title/Pages/Abstract/Publisher/Series number/Issue/URL/author-name text/date/typology relation/standard-number fields/Series relation/Authorship relation/PDF URI/document) + `rsc197` (People) + its Surname/Given-name components + `rsc212` (Series) + its Name component | `publications` (required, `MAX_PUBLICATIONS`-capped) | `{results: CommitOnePublicationResult[], stopped, publications_total, bulk_process_id}` |

**`CommitOnePublicationResult`** (one entry per publication in `commit_publications`' `results`):

| Field | Meaning |
| --- | --- |
| `publication_identifier` | The source's own OAI identifier, echoed back for the client's summary line. |
| `section_id` | `null` only when the whole publication failed before anything was created (its transaction rolled back); `error` names why. |
| `skipped` | `true` when an `rsc205` record with this Code already existed — nothing else was attempted but its PDF, when it had none. |
| `fields_written` | Component tipos actually written on the record. |
| `abstract_skipped` | Abstract variants NOT written, each `{lang, reason}`: `language_not_installed` (unmappable or not a declared data language), `duplicate_language` (an earlier variant already took the slot) or `over_limit` (past the 20 variants planned per publication, `MAX_ABSTRACT_VARIANTS`). |
| `series_section_id` / `series_created` / `series_error` | The resolved Series, whether it was newly created, or why linking it failed. |
| `author_section_ids` / `author_errors` | The resolved Person records linked as authors, and why the others were not. At most 100 authors of one publication are looked up and linked (`MAX_AUTHORS_PER_PUBLICATION`): past that, every name still goes into the author-name text and one `tool.too_many_items` entry gives `details.count` and `details.limit`. |
| `document_imported` / `document_error` | Whether the PDF was imported, or why it wasn't. `resource.conflict`: the record held a document by the time the download ended (asked under the component claim, `IngestInput.beforeMove`), and that one is kept. |

Each `*_error` field is a report issue (`toolErrorBody`: a registered body plus `request_id`) — never a
raw exception's own text, which could carry tipos, ids and driver text to the client.

## How it is registered & surfaced

`tools/tool_bibliography_acquisition/register.json` is a hand-authored flat registration (not a
column-keyed matrix dump like the older in-repo tools):

- `name`: `tool_bibliography_acquisition`, `version`: `1.0.1`, `label`: "Import from journal URL"
  (`lg-eng`).
- `affected_models`: `["section"]`, `show_in_component`: `true`, `active`: `true`.
- `properties`: `{"open_as": "modal"}` — opens inline as a modal, not a separate window.
- `labels`: every UI string the client reads via `get_tool_label(...)` — the URL placeholder, the
  HTML-upload fallback copy, the Series-status strings, the selection-toolbar strings, and a set of
  **per-publication commit-summary labels** (`pub_imported`, `pub_skipped`, `pub_not_imported`,
  `pub_series_linked`/`pub_series_not_linked`, `pub_authors_linked`/`pub_authors_not_linked`,
  `pub_pdf_imported`/`pub_pdf_not_imported`, plus the shared `created`/`reused` status words) —
  added specifically so every line of the commit summary is translatable, not just the static chrome
  around it.

Because the registration carries no `ddo_map`/`tool_config`, surfacing is driven purely by
`affected_models` plus the module's own `isAvailable` hook (`src/core/tools/registry.ts`'s
`getElementTools`) — the button only actually renders on a Publications (`rsc205`) section, narrower
than what `affected_models: ["section"]` alone would allow.

## Source adapter

A single adapter, `ojsOaiAdapter` (`id: 'ojs-oai'`), implements the shared `SourceAdapter` contract
(`tools/tool_bibliography_acquisition/server/lib/sources/types.ts` — deliberately mirrors the
numismatic tool's own `SourceAdapter` shape): `matchesUrl`/`parseSeriesIdentifier` (via
`deriveOaiBaseUrl`, which recognizes either a URL already ending `/oai` or a normal OJS
journal-routing URL and derives the real OAI base from it), `acquire`
(`acquireArticleSet`), `parseSeries`/`parsePublications`, `storageKey`, and an optional
`resolvePdfUrl` (best-effort; some hosts, e.g. some Saguntum-hosted journals, block the landing-page
fetch it needs).

Every page-fetch function (`fetchOaiPage`) checks the harvesting door's own `cf-mitigated` response
header and, on a response that is NOT a well-formed OAI-PMH document (`isOaiPmhDocument`: an HTML
content type, or a body without an `<OAI-PMH` root), routes the body through `looksBlocked`
(`server/lib/acquisition/block-signals.ts` — the same helper and signal set the numismatic tool
uses): either one throws `external.protocol`, surfacing the same "use `preview_html` instead"
guidance. Real OAI-PMH XML is never treated as a bot wall — its article text ("The Forbidden City")
would otherwise trip the weak patterns. The root check is a single linear scan (skipping a BOM,
whitespace, processing instructions and comments, each up to its FIRST terminator), never a regex
over the prolog: a backtracking pattern there is a denial of service any public OAI host could
trigger with one response.

### Page weight bounds

Every page a source parser reads — fetched by `preview_url` or pasted into `preview_html` — loads
through `src/core/harvest/html_selection.ts`, which weighs it while the tree is built: more than
`DEDALO_HARVEST_HTML_MAX_NODES` (200 000) nodes, or elements nested deeper than
`DEDALO_HARVEST_HTML_MAX_DEPTH` (128), refuses the page with `request.invalid_options` and a
sentence saying why, before the tree exists whole. Each loaded page then carries a work budget of
`DEDALO_HARVEST_HTML_WORK_FACTOR` (32) times its size, charged by every selector search and text
read before it runs and by the selector engine for every step it takes while matching (a
descendant selector over deeply nested markup re-walks the ancestors of each candidate), so one
page costs at most that budget, whatever the parser or selector does, before it is refused. The parsers read
their card / record lists outermost — a `<record>` nested inside a `<record>` is not a second record — and find short labels in one pass. A real page
sits far below every bound.

## Examples

Client-side `preview_url` dispatch (background job):

``` js
const response = await self.tool_request({
    action      : 'preview_url',
    background  : true,
    options     : {
        url             : 'https://revistas.usal.es/myjournal/issue/current',
        section_tipo    : self.section_tipo // read, but NOT what gates the action — see above
    }
})
```

The terminal frame's unwrapped `data`, as `build_review` consumes it:

``` json
{
  "series": { "name": "My Journal" },
  "series_status": { "exists": false, "section_id": null },
  "publications": [
    {
      "publicationIdentifier": "oai:ojs.pkp.sfu.ca:article/123",
      "title": "A Study of Something",
      "authors": ["Martín, J."],
      "pages": "45-60",
      "publicationDate": "2024-03-01",
      "landingPageUrl": "https://revistas.usal.es/myjournal/article/view/123"
    }
  ],
  "article_failures": [],
  "publications_truncated_by": 0
}
```

`commit_publications`' per-publication result shape (one entry of `results`):

``` json
{
  "publication_identifier": "oai:ojs.pkp.sfu.ca:article/123",
  "section_tipo": "rsc205",
  "section_id": 5310,
  "error": null,
  "skipped": false,
  "fields_written": ["rsc137", "rsc140", "rsc223", "rsc221", "rsc217", "rsc224", "rsc211", "rsc139"],
  "abstract_skipped": [{ "lang": "eu", "reason": "language_not_installed" }],
  "series_section_id": 70,
  "series_created": true,
  "series_error": null,
  "author_section_ids": [812],
  "author_errors": [],
  "document_imported": true,
  "document_error": null
}
```

## Related

- [tool_numisdata_acquisition](tool_numisdata_acquisition.md) — the same preview-then-commit,
  background-job shape applied to numismatic auction lots instead of journal articles; no shared
  code, but worth reading side by side when extending either.
- [tool_import_zotero](tool_import_zotero.md) — the other Publications-section (`rsc205`) importer,
  for a bibliography already curated and exported from Zotero rather than harvested live.
- [Server contract](../server_contract.md), [Security](../security.md), [Creating new tools](../creating_tools.md)
  — the `ToolServerModule`/`ToolActionContext` contract, the declarative permission gates, and the
  background-job lifecycle this tool relies on.
- Source: `tools/tool_bibliography_acquisition/server/index.ts`; OAI-PMH adapter:
  `tools/tool_bibliography_acquisition/server/lib/sources/ojs_oai/*.ts`; bot-challenge detection:
  `tools/tool_bibliography_acquisition/server/lib/acquisition/block-signals.ts`; abstract escaping:
  `src/core/tools/import_code_lookup.ts`.
