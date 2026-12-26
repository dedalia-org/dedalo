# Search & fragments

Find records by relevance and pull highlighted excerpts — fulltext search, paginated text fragments with page references, and audiovisual fragments with video timecodes and media URLs.

The API exposes four read-only extraction endpoints, all under the `Search` tag in the OpenAPI spec:

| Endpoint | Purpose |
|----------|---------|
| `GET /{db}/tables/{table}/search?q=` | MariaDB FULLTEXT search with a `relevance` score and highlighted `fragments` |
| `GET /{db}/tables/{table}/records/{id}/fragments` | Highlighted text excerpts from a large text column, with page references |
| `GET /{db}/tables/{table}/records/{id}/av-fragments` | Transcription excerpts with their media window and media URLs |
| `GET /{db}/av-indexation-fragment` | Resolve a thesaurus indexation locator to an audiovisual fragment |

All examples below assume the default `BASE_PATH` (`/publication/server_api/v2`) and a database named `dedalo_web`. Every value is bound as a query parameter; identifiers (table, column) are validated against `^[A-Za-z_][A-Za-z0-9_]*$` before use.

!!! info "Bounded by design"
    Fragment extraction is capped to defend against DoS: at most **10 terms** per request, **64 characters** per term, the first **1,000,000 characters** of each text and **2,000,000 characters** in one request (`MAX_FRAGMENT_TERMS`, `MAX_TERM_LENGTH`, `MAX_SCAN_LENGTH`, `MAX_REQUEST_SCAN_CHARS`). A text counts once, whatever the number of terms. When a text was not searched to its end the response [says so](#when-a-text-is-not-searched-to-its-end). Extra terms beyond the tenth are ignored; an oversized term in a fragment request raises a `400`, while in a search's `q` it is only left unhighlighted.

---

## Fulltext search

`GET /{db}/tables/{table}/search`

Runs `MATCH(column) AGAINST(? IN BOOLEAN MODE)` over a **FULLTEXT-indexed** column, orders rows by descending relevance, and augments each row with a numeric `relevance` score and a `fragments` array of highlighted excerpts.

### Parameters

Validated by `fulltextQuerySchema`.

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `q` | string | — | **Required.** 1–512 chars. Boolean mode: `+word` (required), `-word` (excluded), `"phrase"`, `word*` (any ending), parentheses. Up to 20 words (each word of a phrase counts), 6 `*`, each after at least 2 characters, and 3 levels of parentheses; past any of them, or with an unclosed quote or parenthesis, a `400`. |
| `column` | string | *from the table* | Must name a FULLTEXT-indexed text column. Omitted → resolved from the table (see [Which column](#which-column)). |
| `lang` | string | — | `lg-xxx` format. One language variant only — without it a hit comes back once per language row and `pagination.total` counts rows. A `400` on a table without a `lang` column. |
| `limit` | integer | `100` | `0`–`1000`. `0` skips the data query (count-only). |
| `offset` | integer | `0` | `0`–`100000`. |
| `count` | boolean | `false` | `true`/`1` add `pagination.total` (extra `COUNT` query). |
| `resolve_relations` | string (JSON) | — | Forward relation resolution; see [Querying](querying.md). |
| `resolve_inverse_relations` | string (JSON or `true`) | — | Resolve the `dd_relations` column. |

!!! note "Highlighting on search rows is not configurable"
    The per-row `fragments` are extracted with a fixed window of **320 characters** and up to **3 occurrences** per term. Use the [text fragments](#text-fragments) endpoint when you need to tune `max_characters` / `max_occurrences`.

### What is highlighted

The excerpts show the words that made the row match: a word, a `"phrase"` as a whole, and for `word*` the full word found. A word inside a longer one is not a match (`mar` does not mark `Marta`), as in the index. Capitals and accents make no difference: `malaga` marks `Málaga`. A word excluded with `-` is never highlighted, and neither are the operators.

### Example

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/search?q=%2Bguerra+civil&limit=20&count=true"
```

```json
{
  "data": [
    {
      "section_id": 7,
      "lang": "lg-spa",
      "title": "Entrevista con María",
      "relevance": 11.2,
      "fragments": [
        { "text": "...durante la <mark>guerra</mark> civil...", "position": 1204 }
      ]
    }
  ],
  "pagination": { "limit": 20, "offset": 0, "total": 142 }
}
```

The envelope is the shared `RecordList` shape: `data` rows plus `pagination`. `pagination.total` is present only with `count=true`, and an RFC 8288 `Link` header carries `rel="next"` / `rel="prev"` when more pages exist (see [HTTP semantics](http_semantics.md)).

!!! note "Restricted passages"
    Where the server sets [`RESTRICTED_TERMS`](security.md#restricted-passages), a record whose text holds a restricted passage is not found by a search on that text, and `relevance` counts the searched words instead of using the MariaDB score. On that column `>`, `<`, `~` and `@` are refused with a `400`. The text and audiovisual fragments of such a record are cut from the blanked text.

!!! warning "Column must have a FULLTEXT index"
    Searching a column with no FULLTEXT index returns a `400` Validation Error (`Column "…" has no FULLTEXT index; fulltext search is not available on it`), translated from MariaDB error 1191. A column that does not exist on the table also yields a `400`, listing the table's FULLTEXT-indexed columns in a `fulltext_columns` member.

### Which column

A publication names its text column by ontology tipo (the interview transcription is `rsc36` on `audiovisual`), so there is no fixed default. When `column` is omitted the table decides:

1. the configured transcription column (`AV_TRANSCRIPTION_COLUMN`, default `rsc36`), then `transcription`, when it has its own FULLTEXT index;
2. else the table's **sole** FULLTEXT-indexed column;
3. several and none preferred → `400` asking for `?column=`, listing them in `fulltext_columns`;
4. none → `422` `fulltext-not-configured` (`table` member) — the table offers no fulltext.

Text fragments resolve the same way, then fall back to a transcription column (step 1's names) that merely exists, since the scan needs no index. `GET /{db}/tables/{table}` marks each column `fulltext: true|false`: the true ones are what `?column=` of search may name.

---

## Text fragments

`GET /{db}/tables/{table}/records/{id}/fragments`

Extracts highlighted excerpts around each occurrence of the search `terms` in a single text column of one record — ideal for long publication texts (books, theses, transcriptions). When the text carries `[page-n-X]` markers, each fragment reports the page it falls on.

### Parameters

Validated by `fragmentsQuerySchema`.

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `terms` | string | — | **Required.** 1–512 chars. Whitespace-separated, matched **literally** and **case-insensitively** (not boolean operators). |
| `column` | string | *from the table* | Column holding the text. Omitted → resolved from the table (see [Which column](#which-column)). |
| `lang` | string | — | `lg-xxx` format. Selects one language variant; ignored if the table has no `lang` column. |
| `max_characters` | integer | `320` | `10`–`5000`. Context window per fragment. |
| `max_occurrences` | integer | `1` | `1`–`10`. Maximum fragments per term. |

### Example

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/publications/records/123/fragments?terms=economia&max_occurrences=3&max_characters=400"
```

```json
{
  "data": [
    { "text": "...the <mark>war</mark> started when...", "page": 27, "position": 5340 }
  ],
  "meta": { "section_id": 123, "terms": "economia" }
}
```

Each item is `{ text, page?, position }`: `text` wraps matched terms in `<mark>…</mark>` and prefixes/suffixes `...` when truncated (its format: [Excerpts are HTML](#excerpts-are-html)); `position` is the character offset of the match in the source text; `page` is the number from the last `[page-n-X]` marker before that position, and is omitted when no marker precedes it. `meta.terms` echoes the request.

### When a text is not searched to its end

A text longer than the bounds above, or the last texts of a request that has spent its 2,000,000 characters, is searched only in part. The answer then has a top-level `notices` entry, so an empty `data` is never mistaken for "the word is not there":

```json
"notices": [
  {
    "code": "fragments.scan_truncated",
    "section_ids": [123],
    "message": "The text of these records was not searched to its end, so a passage may be missing: at most 1000000 characters of one text, 2000000 of one request and 50 tapes of one interview are searched"
  }
]
```

`section_ids` are the records whose text was cut: the record itself here, the tapes on an interview's audiovisual fragments (the tapes past the 50th, which are not read, included), the rows on a search. The key is absent when every text was read whole. In a search it concerns only the excerpts: the rows found and their `relevance` come from the index, which covers the whole text.

### Excerpts are HTML

Every highlighted excerpt (`fragments[].text` of a search, `text` here, `transcription` of the AV fragments) is an HTML fragment whose **only tag is `<mark>`**. The published text is rich text, so before cutting it the API removes its tags (the end of a paragraph or a line leaves one space) and decodes its entities; then it escapes `&`, `<` and `>`. The `transcription` of an [AV indexation fragment](#av-indexation-fragment) is served the same way, without `<mark>`. Insert the value as HTML: it needs no sanitizing. To use it as plain text, remove `<mark>` and `</mark>` and decode those three entities.

Terms are looked for in the text as it reads: `l'home` finds `l&#39;home`, and a word is found across an inline tag. Dédalo's own marks (`[page-n-2]`, `[TC_…_TC]`) stay in the excerpt.

---

## Audiovisual fragments

`GET /{db}/tables/{table}/records/{id}/av-fragments`

Like text fragments, but tuned for audiovisual transcriptions: each excerpt becomes a playable media window (see *How the window is estimated* below). What `{table}` is decides what is searched:

- the **audiovisual** table (`AV_MEDIA_TABLE`, default `audiovisual`) — that record's own transcription (`AV_TRANSCRIPTION_COLUMN`, default `rsc36`), video and subtitles;
- the **interview** table (`AV_TABLE`, default `interview`) — the tapes its relation column (`AV_INTERVIEW_MEDIA_COLUMN`, default `audiovisual`) names, the first 50 (a longer list is said in `notices`), in relation order and in the interview's language; each fragment carries the media of **its own** tape, and `max_occurrences` caps each term across all the tapes, not per tape;
- any other table that carries a transcription column — that record's own text (and its `video`/`subtitles` columns, if it has them);
- anything else — `501` `av-not-configured`.

### Parameters

Validated by `avFragmentsQuerySchema`. **There is no `column` parameter** — the transcription column is fixed.

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `terms` | string | — | **Required.** 1–512 chars. Whitespace-separated, literal, case-insensitive. |
| `lang` | string | — | `lg-xxx` format; selects one language variant when the table has a `lang` column. |
| `max_characters` | integer | `320` | `10`–`5000`. |
| `max_occurrences` | integer | `1` | `1`–`10`. |

### Example

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/tables/interview/records/46/av-fragments?terms=guerra&max_characters=500"
```

```json
{
  "data": [
    {
      "transcription": "...we crossed the <mark>border</mark> at night...",
      "media": {
        "video_url": "/dedalo/media/av/404/rsc35_rsc167_84.mp4?vbegin=120&vend=180",
        "image_url": "/dedalo/media/av/posterframe/rsc35_rsc167_84.jpg",
        "subtitles_url": "/dedalo/publication/server_api/v1/subtitles/?section_id=84&lang=lg-spa&tc_in=120&tc_out=180",
        "tc_in": 120,
        "tc_out": 180
      },
      "speakers": []
    }
  ],
  "meta": { "section_id": 46, "terms": "guerra" }
}
```

Each item is `{ transcription, media, speakers }`:

- `transcription` — the highlighted excerpt (`<mark>` around terms; [an HTML fragment](#excerpts-are-html)).
- `media.tc_in` / `media.tc_out` — the window (whole seconds) in which the excerpt is spoken; both are `0` when the transcription carries no timecode mark, and `tc_out` alone is `0` ("play on") when the end cannot be placed after the start.

**How the window is estimated.** A transcription carries sparse `[TC_HH:MM:SS.mmm_TC]` point marks. The second of any character between two marks is interpolated linearly over the *spoken* characters of that stretch — other marks (`[index-…]`, `[page-…]`…), HTML tags and entities are not counted — so the estimate is exact at a mark and proportional between marks (an excerpt edge that falls inside a mark counts from the mark's start). Before the first mark and after the last, the record's own average speaking rate extrapolates. `tc_in` is the estimate at the excerpt's first character, floored; `tc_out` at its last, ceiled — the clip plays the excerpt shown and never cuts its first or last word. (Divergence from v1's `OptimizeTC`, which snapped to a mark within 55 characters and counted mark text as speech: WC-2026-12-07-publication-api-v2-timecode-estimate.)
- `media.video_url` — the stored video with `?vbegin={tc_in}&vend={tc_out}` (whole seconds, widened outward), so the URL itself addresses the clip window. Diffusion stores the video as a path (`/dedalo/media/av/404/…mp4`), which is used **as is**, like any `/records` value; only a bare file name is placed under `MEDIA_BASE_URL`. Empty string when the record has no video.
- `media.image_url` — the video's **posterframe**, derived from the video path as v1 does: the quality folder after `av/` becomes `posterframe`, the extension `.jpg` (`…/av/404/x.mp4` → `…/av/posterframe/x.jpg`; a bucket subfolder stays: `…/av/404/0/x.mp4` → `…/av/posterframe/0/x.jpg`). Empty string without a video, or when the video has no `av/<quality>/` folder (a bare file name, a foreign URL).
- `media.subtitles_url` — the stored subtitles URL (`AV_SUBTITLES_COLUMN`) with the window appended as v1's `tc_in` / `tc_out` keys (each only when non-zero). Empty string when the record has none.
- `speakers` — always an empty array on this endpoint; use [`/av-indexation-fragment`](#av-indexation-fragment) for speaker data.

!!! note "Media base URL"
    `MEDIA_BASE_URL` applies only to a bare stored file name. Stored paths and URLs are returned as stored.

---

## AV indexation fragment

`GET /{db}/av-indexation-fragment`

Resolves a **thesaurus indexation locator** — a pointer left by an indexer on a tagged passage of an **audiovisual** record (`section_tipo` `rsc167`) — into the corresponding fragment: the tagged passage (or a timecode window's), media URLs, the interview's informants as speakers, and the thesaurus terms attached to that tag.

This route is **not** scoped by `tables/{table}`; it reads the audiovisual table, the interview holding the tape, the informant table and the thesaurus tables (the `AV_*` keys, see [Deployment](deployment.md)). It lives directly under `/{db}`.

### Parameters

Validated by `avIndexationParamsSchema`. All are query parameters.

| Parameter | Type | Default | Notes |
|-----------|------|---------|-------|
| `section_id` | integer | — | **Required.** Positive. The audiovisual record (not the interview: their ids differ). |
| `section_tipo` | string | — | Optional. Echoed back in `data.locator`; matched in `terms` when given. |
| `component_tipo` | string | — | Optional. Required (together with `tag_id`) to resolve `terms`. |
| `tag_id` | integer | — | Optional. Without a window, the passage is this tag's. Required (together with `component_tipo`) to resolve `terms`. |
| `tc_in` | number | `0` | Optional, `≥ 0`. Start timecode (seconds). |
| `tc_out` | number | `0` | Optional, `≥ 0`. End timecode (seconds). A window (`tc_out` > `tc_in`) wins over `tag_id`. |
| `lang` | string | — | `lg-xxx` format; one language row of the audiovisual record (without it, the first in `lang` order). |

### Example

```bash
curl "http://localhost:3100/publication/server_api/v2/dedalo_web/av-indexation-fragment?section_id=84&section_tipo=rsc167&component_tipo=rsc36&tag_id=52&lang=lg-spa"
```

```json
{
  "data": {
    "locator": { "section_id": 84, "section_tipo": "rsc167", "component_tipo": "rsc36", "tag_id": 52, "tc_in": 116, "tc_out": 130.5 },
    "transcription": "We crossed the border at night...",
    "media": {
      "video_url": "/dedalo/media/av/404/rsc35_rsc167_84.mp4?vbegin=116&vend=131",
      "image_url": "/dedalo/media/av/posterframe/rsc35_rsc167_84.jpg",
      "subtitles_url": "/dedalo/publication/server_api/v1/subtitles/?section_id=84&lang=lg-spa&tc_in=116&tc_out=130.5",
      "tc_in": 116,
      "tc_out": 130.5
    },
    "speakers": [
      { "name": "María García", "role": "informant" }
    ],
    "terms": [
      { "term_id": "ts1_23", "term": "Exile" }
    ]
  }
}
```

Notes on the response:

- The envelope is a single object under `data` (not an array): `{ locator, transcription, media, speakers, terms }`, with a top-level `notices` array when something was left out.
- `transcription` — the passage, with Dédalo's marks and all tags removed and whitespace collapsed. It is an HTML fragment without tags: `&`, `<` and `>` are escaped (`Pérez &amp; Fills`), so insert it as HTML ([Excerpts are HTML](#excerpts-are-html)):
    - with a window (`tc_out` > `tc_in`): every stretch of the transcription (from one `[TC_…_TC]` mark to the next; text before the first mark starts at second 0, the last runs on) that overlaps it;
    - else with a `tag_id`: the text between that tag's index-in `[index-…-{tag_id}…]` and index-out `[/index-…-{tag_id}…]` marks (as v1's `fragment_from_index_locator`); `tc_in` is the last `[TC_…_TC]` mark at or before the index-in (`0` when none), `tc_out` the first at or after the index-out (`0`, "play on", when the passage runs past the last mark). A tag the transcription does not carry is a `404`;
    - else the whole transcription.
- `locator.tc_in` / `locator.tc_out` and `media.tc_in` / `media.tc_out` echo the resolved window.
- `media` follows the [av-fragments rules](#audiovisual-fragments): the stored video with the window, its derived posterframe, the stored subtitles URL with the window.
- `speakers` — the informants of the interview whose relation column (`AV_INTERVIEW_MEDIA_COLUMN`) holds this tape, read from `AV_SPEAKER_TABLE` through `AV_INTERVIEW_SPEAKER_COLUMN`, in relation order, as `{ name, role: "informant" }`. The first 50 are listed; for an interview that names more, a `notices` entry with the code `resolve.truncated` says so. Empty when the interview, the informant table or a relation column was not published.
- `terms` lists the thesaurus terms (`{ term_id, term }`, up to 10 distinct terms, in `term_id` order) attached to the locator, labelled in the language of the transcription served (a table without a `lang` column counts as that language). A term with no label in that language is still listed, labelled from another language, so no term attached to the locator is left out. It is **only populated when both `component_tipo` and `tag_id` are supplied**; otherwise it is an empty array. A term is listed only when **one** locator of its indexation carries the requested `section_id`, `component_tipo` and `tag_id` together (and `section_tipo`, when that is supplied) — a term whose locators carry them separately, or for another component or section, is not. Terms are looked up across `AV_THESAURUS_TABLES` when set, else across every published table that carries `term_id`, `term` and `indexation` (thesaurus table names are per install); a lookup error degrades to `[]` (a request time or budget stop still fails the request).

!!! warning "404 when the record is missing"
    A `section_id` with no matching audiovisual row (in `lang`, when given) returns `404` `Record not found: audiovisual/…` as an `application/problem+json` body. A database without the audiovisual table or its transcription column answers `501` `av-not-configured`.

---

## Errors, caching & limits

These endpoints follow the same conventions as the rest of the API (see [HTTP semantics](http_semantics.md)):

- **Validation** (`400`) — a `q` past the [bounds of the search](#parameters), missing/oversized `q` or `terms` (a single word over 64 characters is refused in a fragment request's `terms`; in a search's `q` it is simply not highlighted — highlighting never fails a search), unknown `column` (with `fulltext_columns`), an omitted `column` on a table with several FULLTEXT columns (with `fulltext_columns`), a column without a FULLTEXT index, malformed `lang`, out-of-range `max_characters` / `max_occurrences`. The body is RFC 9457 Problem Details, with an `errors:[{ pointer, message }]` array.
- **Fulltext not configured** (`422`) — `column` omitted on a table with no column to default to (see [Which column](#which-column)).
- **AV not configured** (`501`) — AV fragments / AV indexation on a database without the audiovisual table or its transcription column (a non-AV publication; the `AV_*` keys). Carries `media_table` and `transcription_column`.
- **Not found** (`404`) — unknown db/table, or a record/section that does not exist.
- **Caching** — successful responses carry `Cache-Control: public, max-age=N` (`private, max-age=N`, or `private, no-cache` when `CACHE_MAX_AGE` is `0`, plus `Vary: X-API-Key`, when `API_KEYS` is set) and a weak `ETag`; `If-None-Match` yields `304`. The processing time is in the `X-Response-Time` header.
- **Pagination** — only the `search` endpoint paginates (`limit`/`offset`/`count` + `Link` header); the per-record fragment endpoints return all extracted fragments inline.

---

## Related

- [Endpoints overview](endpoints.md) — the full route map.
- [Querying records](querying.md) — filters, sort, field selection, pagination and relation resolution shared with `search`.
- [HTTP semantics](http_semantics.md) — error format, caching/ETag, `Link` headers, rate limiting and timeouts.
- [Publication API v2](../index.md) — version landing page.
