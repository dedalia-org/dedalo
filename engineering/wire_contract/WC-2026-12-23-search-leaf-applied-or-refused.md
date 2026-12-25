# WC-2026-12-23-search-leaf-applied-or-refused — a filter leaf is applied, or the search is refused (RDA-021/030/031/038/040/043)

**Adopted:** 2026-12-23 · **Area:** SQO filters (every builder family, shallow and deep), Time
Machine component search, the MCP typed filter and find_or_create

## Shape before (TS)

A builder with no clause for a leaf returned `false` and the leaf vanished: under `$and` the answer
was the whole section, unmarked, in the list, the count, an export or a bulk tool.

- The panel's `"only_operator"` placeholder was a value outside the relation family: number `*` with it
  answered `= 0`, email / IRI / JSON answered nothing.
- `q_split` cut the term of `=`, `==`, `!=` and a literal: a value of several words was never found.
- `date_mode` period took calendar bounds: 45 days or 18 months dropped the leaf; every operator read as `=`.
- `date_mode` range ignored a typed `end`; alone, it dropped the leaf.
- MCP `eq` / `empty` / `not_empty` were glued to the value: dropped on a date and a relation_index;
  `eq` on a number compared with 0. find_or_create returned some other record.
- `!*` on a relation or a date, and `!==` on a relation, left out the records whose whole column is NULL.

## Shape after (TS)

- One law, `src/core/search/leaf_law.ts`: a leaf that asks something is applied, or the search is refused
  (`search.invalid_sqo`, 400). A leaf with content and no `path` / component, and a group operator whose
  value is not a list, are refused too.
- Contribute nothing, as before: an empty input (owner C41), text that is no date on a date field with no
  `q_operator` (RCZ-100), a yearless date on a `timestamp` column
  (WC-2026-08-09-tm-date-search-yearless-q-drops).
- Text with no digit on a record id and no `q_operator`: matches no record.
- `"only_operator"` is no value in every family, in `conform.ts` and in `tm_filter.ts`.
- `=`, `==`, `!=`, `!!`, a literal and a wildcard keep the whole term under `q_split`; free words and `-` split.
- Period: independent integer fields, compared by the operator asked, on the seconds the save stamps.
- Range: start + end = overlap; end alone = the range starts no later than it; end alone with a
  directional operator = compared with the stored end; a directional operator with both = refused.
- A date value in a container the mode does not read, a month 13, a day with no month: refused.
- Number `==5` is `=5`.
- `!*` / `!==` answer the NULL-column records.
- MCP: the operator travels in `q_operator` in the field family's spelling. A number field given text is
  `request.invalid`; `dedalo_search_section` reads its query the same way.
- MCP scalar writes store the model's own shape: a date text becomes `{start:{…}}`, a numeric text a
  number, an IRI text `{iri}`. A date text used to be stored as `{value:"1933"}`, which no search finds.

## Gates

`search_deep_semantics_native` (every family × operator; what is refused; the kept rulings; whole-term
operators, shallow and over a hop), `search_date_and_ancestors_native` (period and range on rows stamped by
the save door), `tm_filter`, `mcp_discovery` (op × field kind), `mcp_find_or_create_race_native` (number, date),
`builder_shallow_snapshot` (named, counted rewrites; the fixture is unchanged).

**Fixture interaction (DEC-14b):** none known; no fixture was edited.

## Addendum 2026-12-23 (S3 of the same area: RDA-143/159/190/191/201/213/224/231/232)

**A group is read whole, or refused.** Refused at the door (`request.invalid_rqo`) and in `sanitizeClientSqo` /
`conformFilter` / `tm_filter` (`search.invalid_sqo`); each was answered from a part of what was asked:

- a group with two non-empty operators, an unknown `$` operator, or leaf keys beside its operator; a leaf with a
  `$` key. The five operators are bounded alike at every level (path steps, q bytes);
- `filter_by_locators_op: 'AND'`: read as OR in `related` mode. The server's own AND callers are unchanged;
- a relation `q_operator` other than `*`, `!*`, `=`, `==`, `!=`, `!==`: read as "contains";
- a date object that holds content and no readable date.

**An order entry orders, or is refused** (`search.invalid_sqo`): no path, a last step naming neither
`component_tipo` nor `column`, an unknown `mode`. Each nullable key carries its own `NULLS LAST`; a repeated key is
skipped (it failed the query, or ordered nothing).

**A leaf is read as it was typed.**

- One leading `=` or `+` is the operator; the rest of the text is the term (`a=b`, `C++`). `=x*` is the wildcard `x*`.
- `unaccent: false` compares accents, on string, IRI and JSON. `type` stays accepted and inert.
- IRI `!!` is implemented (it was `engine.uncovered_scope`, while the panel offers it).
- Date `q_operator: '=='`: the same date with the same precision. MCP `dedalo_find_or_create` matches a date so:
  `1936` no longer returns a record dated to a day of 1936.
- `...` in the operator box beside a whole range (`5...9`) is that range; it was read as "up to 5".
- Several searched sections stored in different tables: the filter is rendered per table. The logs' `timestamp`
  and the text store were read with the first table's shape, so a branch lost its records.

**Time Machine columns.** Number: `a...b`, `...` and `,` are applied. `=` on Tipo / Section tipo is equality, and on
Value "contains". `*` / `!*` typed in the value box are the operators. An operator the column does not have (`-` on
a number, `!!`) is refused; it was read as `=`.

**The root user on a path.** `dd128/-1` stays out of reach of a hop and of `!!` (SEC7-100), except for its username
(`dd132`), which "who" and "created by" columns already show: `-root` listed root's own rows.

Gates: `search_bounds_linear_native`, `sqo_client_nulls`, `search_order_lang_less_native`, `search_deep_semantics_native`,
`search_multisection_deep_path_dedup_native`, `tm_filter`, `root_user_hidden_tripwire`, `mcp_find_or_create_race_native`.

## Addendum 2026-12-23 (owner rulings: several values, two operators)

**Several values in one `q` array are alternatives.** Only the first was read. Every non-relation family, rows and
count, shallow and over a hop, and `tm_filter`:

- any of the positive values; none of the negated ones (`!=`, `-`, `!*`, in `q_operator` or typed). Over a hop the
  positive values are one condition on ONE related record; each negated value excludes on its own;
- under `q_split` the words of one value go together, the values apart;
- `null`, `""` and `{value:""}` members hold nothing. A list of one value, and `"only_operator"`, read as before;
- at most 256 values a leaf; each value (each word under `q_split`) is one term of `searchTermsPerSqo`.
- A log row holds one actor (`user_id`, dd543): several locators are any of them, or none of them.
- UNCHANGED: a relation column's locator array is still "holds all of them".

**Two operators in one leaf are refused** (`search.invalid_sqo`): `q_operator` beside a different one in `q`. One was
ignored: `>` with `>=5` read `>5` on a number; on a date the typed one won, which ends that rule of WC-036. The same
one twice is that one; `=` and `==` are one, but on a date. Text families read one sign: beside `q_operator` the whole
`q` is text (`=` with `=x` searched `x`). MCP date text sends its typed comparison as `q_operator`.

Gates: `search_deep_semantics_native`, `tm_filter`, `builder_shallow_snapshot` (counted rewrites), `mcp_discovery`.

## Addendum 2026-12-23 (owner decision: refuse instead of widening)

**Text on a number field is refused** (`search.invalid_sqo`, the public sentence quotes the text). SEARCH-02
compared it as 0: `roma`, `>=x`, `1.000,5` answered the records holding zero, `!=x` all the others.

- Every operator, every value of a list, shallow and over a hop. In a range a BLANK side is open (C41); a side of
  text is refused (`abc...`, `5...abc`). The record id keeps "no digit = open side".
- One `$or` that asks the SAME text, with no `q_operator`, of a number field and of a field of another kind: the
  number field matches no record, the others answer. That is the picker, which sends one text to every field of its
  target. Under `$and`, alone, or among number fields only, the text is refused.
- An operator with no value (`>`, `=`) asks nothing, as before. Time Machine's own number columns keep "matches no row".

**A malformed legacy function key is refused** (WC-012, amendment 4); it no longer contributes nothing.

**Client:** the quick search shows the public sentence of `search.invalid_sqo` where it said "search failed"; the lists
already show it.

Gates: `search_number_open_between_native`, `search_deep_semantics_native`, `builder_shallow_snapshot` (35 counted
rewrites), `search_filter_by_list_function`, browser `test_service_autocomplete`.

## Addendum 2026-12-23 (RDA-635/636/649/650/657/658/660/661/667/673/680)

**A sign inside a text is its text** (RDA-657). With `q_split` and no `q_operator`, a sign standing alone after the
first word (`Museo Nacional - Sala 3`, `Lote = 5`) was glued to the next word and read as an operator: `-` excluded
it, so a record was not found by its own title. It is a word now. A sign glued to a word (`-word`), and one at the
start of the text (`- word`), keep their meaning. RDA-1589: the same for a quoted word among other words
(`Moneda 'Roma' plata` asked that the whole value be `Roma`) and a star between blanks (`Tesoro Dinar * RIC 25`
asked that it begin with `Dinar`); the star asks nothing. A term quoted whole, or ending in a star, is unchanged.

**A star under `!=` is a star** (RDA-667). `!=x*`, `!=*x`, `!=*x*` on an IRI compared the whole address with `x`, and
on a json field the one-edge forms read "does not contain". They exclude what the same text with `=` finds.

**One operator inside a number list** (RDA-636/660). On a record id and on the Time Machine number columns `!=3,5` and
`>=3,5` read as "3 or 5" and `!=1...9` as 1 to 9. Refused (`search.invalid_sqo`), as is a list that holds a range.
`!=` is offered in the record id's panel, and its search box keeps the `!` (RDA-649).

**An unknown operator on `component_relation_children` is refused** (RDA-650), as on every relation; it was read as "is
one of". `=` and `==` are read there too.

**A typed clock time is a period of its own** (RDA-658). `14:30` of a day ran to 14:29:59 of the NEXT day; it is that
minute, `14` that hour, under every comparison. A date with no clock time is unchanged.

**Every listed value is counted, and an address is no text** (RDA-635). A member that holds a value beside a
`section_tipo` counted as part of a locator list, which is one term whatever its length. It counts as one term each
(its words under `q_split`). A locator on a text, IRI or json field is refused; it was searched as `[object Object]`.

**Time Machine: the filter narrows every read** (RDA-661/673). With `filter_by_locators`, or the deleted-records list,
the component conditions of `sqo.filter` were dropped, rows and count. They are ANDed to the scope. A `column_name`
condition is honoured only as the one direct member of the top `$and` on `tipo`, with no `filter_by_locators`; any other
is refused (`search.invalid_sqo`) where it answered the whole history. A condition on the recorded value (dd1574) from a
reader who may not read every row's value is `perm.denied`, by the law its sort has (RCZ-025): a match would tell
what the cell withholds.

**A duration sorts by its length** (RDA-680): a `date_mode: period` column read `start.time`, which it never holds.

Gates: `search_deep_semantics_native`, `search_section_id_open_between_native`, `search_bounds_linear_native`,
`search_operators`, `search_date_and_ancestors_native`, `search_order_identity_native`, `builder_shallow_snapshot` (27
counted rewrites), `tm_filter`, `tm_history_visibility_native`, `tm_inspector_access_native`.

## Addendum 2026-12-24 (RDA-1709/1313)

**`!=` is listed for a number too.** `search_operators_info` / `search_options_title` of `component_number` carry
`'!=' : 'different_from'` after `!*`. The number search box keeps every sign the builder reads: it turned `-10...-5`
into `-10...5` and `!=5` into `5`. A text pasted in the record id box keeps the list, range or comparison of each line.

Gates: `search_operators`, `section_elements_context_native`, `component_settle_native`.

## Addendum 2026-12-24 (RDA-1590/1668/1672/1608)

**`=x*` is the wildcard on a text field too** (RDA-1590). Beside `=`, glued or in `q_operator`, the star at the edge of a
text, email or text-area term was compared as a character, so `=museo*` found nothing while `!=museo*` excluded what
begins with it. It reads as on an IRI and a json field. A quoted star (`='x*'`) is its text.

**A value beside an operator that takes none is refused** (RDA-1668). `!*` or `!!` with a value, and `*` with one outside
the text fields, answered every empty record (every duplicate, every filled one) and dropped the value: now
`search.invalid_sqo`, on every field, relations and Time Machine columns included. In a text field `*` beside a value
anchors it (`*casa`, ends with); the Time Machine columns do the same now. On a date or a record id, `*casa` in `q` with
no `q_operator` is the picker's text for all its fields (RCZ-100): the date drops it and the record id matches none, as
before, so the text fields beside them still answer.

**The Time Machine Value filter reads a backslash as text** (RDA-1672). It was the pattern's escape character: a path was
not found, and a term ending in one answered 500. A backslash and a double quote typed there are matched as the
snapshot's JSON writes them; `==` still compares with the whole JSON text. `%` and `_` stay wildcards.

**A typed clock time on the When columns** (RDA-1608). On the activity log and the Time Machine the hour, minute and second
of a full date were dropped (`>` 14:30 began the next day). They bound the period they name, as on every date field
(RDA-658). With no clock time the SQL is unchanged.

Gates: `search_deep_semantics_native`, `builder_shallow_snapshot`, `tm_filter`, `secret_value_never_raw_native`,
`search_pattern_escape_tripwire` (every bound LIKE pattern is a named site), `search_date_and_ancestors_native`.
