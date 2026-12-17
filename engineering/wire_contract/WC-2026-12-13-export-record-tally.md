# WC-2026-12-13-export-record-tally — one running output tally per export record; the export's size laws judged before the work

- **Date:** 2026-12-13 (RC deep audit delta — lane C10: RCY-014, RCY-046, RCY-047, RCY-048,
  RCY-049, RCY-173, RCY-174, RCX-073 residue).
- Amends: WC-2026-12-06-export-record-output-bound (the bound now covers the record's WHOLE output,
  every format), WC-2026-12-05-export-separator-bound (judged at open),
  WC-2026-12-06-tsv-formula-after-collapse (the qualifier half).
- Code: `src/diffusion/export/record_bound.ts` (`RecordTally`, `openRecordTally`,
  `chargeRecordOutput`, `PATH_NODE_CHARS`), `src/diffusion/resolve/resolver.ts`
  (`ExportAtomRun.recordTally`, charged per path node in `resolveRecordAtoms`),
  `src/diffusion/export/atoms.ts` (`pushAtom`, `assertCallerSeparators`),
  `src/diffusion/export/join_atoms.ts` (`atomCharsBound`; the mirror charges the record tally),
  `src/diffusion/export/grid.ts` (`distinctExportDdos`, `assertColumnRoom`, `exportRunShape`,
  `drainBufferedGrid`, `chargedRawCell`), `src/diffusion/export/selection_cursor.ts`
  (`SelectionCursor.assertLive`), `tools/tool_export/server/{export_job,artifact_store}.ts`
  (`manifestOptions` records the run shape; `eachJob` replaces `listJobs`),
  `tools/tool_export/server/writers/delimited.ts` (`tsvCell`).
- Config: `DEDALO_EXPORT_BUFFERED_MAX_CHARS` (64 Mi), `DEDALO_TABLE_MAX_COLUMNS` (16 384).

CLASS: an export producer that builds caller- or data-sized output before any bound counts it.
The old bound sized two products (grid_value rows, the parents mirror); the walk's path nodes
(N^depth over shared target sets), its atoms, the raw cells and a duplicated ddo's copy were
uncounted, and the buffered answer, the column set and the persisted options had no ceiling.

## Shape before → after

| Site | Before | After |
|---|---|---|
| one record, any format | refused only for rows / one mirror cell past `DEDALO_EXPORT_RECORD_MAX_CHARS` | one tally per record charged by every producer before it builds (walk node + atom: text + join separators + 64 for its segment; raw cell: its text; grid row copies; the mirror) → `export.record_too_large` {limit, section_id}; `section_id` is the row lines' `rec` (a STRING) in every refusal — the mirror's used to be the number |
| `ar_ddo_to_export` | a repeated ddo walked and joined twice (grid cells `a \| a`) | identical ddos export once (first kept; same columns, same order); entries charged to the request budget (`export.ar_ddo_to_export`) |
| grid_value columns | unbounded | past `DEDALO_TABLE_MAX_COLUMNS` → `export.format_limit` {format:'table_columns', limit} before the column exists |
| buffered get_export_grid | ≤ 1000 records, no size cap | the envelope's total row/col/end size ≤ `DEDALO_EXPORT_BUFFERED_MAX_CHARS` → `export.format_limit` {format:'json_envelope', limit}; the cursor is released |
| caller separators | refused per record inside the walk (a half-written stream / a failed job) | judged at OPEN for every ddo → `request.invalid_options`, no cursor, no line |
| `fill_the_gaps` / `data_format` / `breakdown` | persisted and echoed raw (`meta.fill_the_gaps` = the caller's value) | read once (`exportRunShape`): fill_the_gaps boolean or absent, else `request.invalid_options`; the others fall back in their closed sets (unchanged); the meta line and the recorded manifest carry the values the run used |
| export job listing | every manifest + request held at once | streamed one at a time (`eachJob`) |
| request-path cursor cut (lifetime / idle) | the walk went on through its fetched page (up to 10 000 records) | the producer asks the cursor at every record boundary: the cut's refusal (`export.deadline_exceeded` / `export.consumer_idle`) at the next record |
| TSV field starting with `"` | written bare — a qualifier-stripping importer read `"=…"` as `=…` | written qualified (inner quotes doubled): the importer reads the text as stored |

## Gates

- `test/unit/export_record_tally_native.test.ts` A–I. Mutants red: walk node charge (A, B), atom
  charge (B), raw charge (C), ddo dedupe (D), column ceiling (E), buffered cap (F), separators at
  open (G, H, I), manifest shape (H), cursor liveness (I). The meta echo mutant is equivalent
  (junk fill_the_gaps is refused before the meta line).
- `test/unit/tool_export_parents_native.test.ts` "RCX-075 / RCY-014" — the mirror charged in full to
  the record tally. Mutant (own tally) red.
- `test/unit/export_record_bound_native.test.ts` §3 — the row copies. Mutant (no row charge) red.
- `test/unit/tool_export_delimited_html_writers_native.test.ts` "RCY-174". Mutant red.

## Fixture interaction

None: no frozen oracle fixture carries a refusal, a duplicated ddo, a quote-led TSV field or the
buffered/streamed size bounds; ordinary exports are byte-identical.

## Addendum 2026-12-13 — review folds

- **The buffered cap counts each kept line as SERIALIZED** (`JSON.stringify(line).length`): a quote
  or backslash costs 2, a control character 6. Counting the characters held let a 1 Mi cap answer
  5 Mi.
- **`ar_ddo_to_export` longer than `DEDALO_TABLE_MAX_COLUMNS`** is refused at open
  (`export.format_limit` {format:'table_columns'}) before any entry is read — each ddo is a column at
  least, and a background run has no request budget.
- **Duplicates are judged key-order-blind** (objects compared with sorted keys), and **a removed
  duplicate keeps every later entry its CALLER index**: the column ordinal (column identity) and every
  error naming `ar_ddo_to_export[n]` point at the caller's own entry (`compileExportPlan`'s
  `callerOrdinals`).
- Gates: `export_record_tally_native` D2 (key order, caller index), D3 (count), F2 (exact serialized
  boundary). Mutants red: sorted key dropped (D2), ordinal = narrowed index (D2), count check dropped
  (D3), held-character count restored (F2).

## Addendum 2026-12-17 — Phase C re-audit (Z6: RCZ-027, RCZ-042, RCZ-129, RCZ-028)

CLASS (RCY-047, "charge every producer, by weight"): three producers of one record's export walk
still charged nothing or a constant. All now charge through ONE door, `chargeWalkNode`
(`record_bound.ts`), before the work:

| Site | Before | After |
|---|---|---|
| relation fan-out (`atoms.ts` `fanOutRelation`, every depth: frames, compact and references sub-walks re-enter it) | nothing per visit; a fan-out of empty leaves was unbounded CPU | `PATH_NODE_CHARS` per (locator × child) visit |
| declared walk (`resolver.ts` `resolveRecordAtoms`) | 64 per node, but every node copied two arrays as long as its depth and every leaf event kept them | a node is one parent-linked frame (O(1)); a leaf event is charged `(steps + 1) × PATH_NODE_CHARS` before its path is materialized |
| media capture (`atoms.ts` `mediaCapture`) | nothing (a URL-less leaf resolves null and never reached `pushAtom`); dedupe by linear scan (O(M²)) | each NEW address of an atom charged `PATH_NODE_CHARS`; dedupe O(1) on the run's key index (`ExportRun.mediaKeys`) |

Every `WALK_CHECKPOINT_EVERY` (1024) walk nodes the walk yields one macrotask and asks the cursor's
liveness (`RecordTally.checkpoint` = `SelectionCursor.assertLive`): a cut cursor stops a heavy
record's walk inside the record, and the walk no longer starves the event loop.

RCZ-028 (judge before the data work): `assertExportDeclarationReadable` runs Gate A/B BEFORE it
resolves the `dedalo_raw` frame columns, so the whole-section slot scans run only over pairs the
caller was granted; a pair whose component the ontology does not know is never scanned (admins
included).

Wire: an export that passed before may now refuse `export.record_too_large` {limit, section_id}
when its fan-out visits, its long declared path or its media reads push the record past
`DEDALO_EXPORT_RECORD_MAX_CHARS` (default unchanged). A non-admin's denied `dedalo_raw` pair is
refused `perm.denied` as before, sooner.

Gates: `export_record_tally_native` A/B (leaf path weight), J (fan-out visits — the visits alone
refuse), K (media capture); `export_gate_b_native` "THE ORDER, frame half". Mutants red: fan-out
charge dropped (J), media charge dropped (K), leaf weight dropped (A, B, K), frame scan moved
before Gate B (frame half).

## Addendum 2026-12-17 (b) — the declared path is bounded at open (RCZ-042, coordinator ruling)

The walk is O(1) per node (above), but a declared path was still bounded only by the options
bag (512 KiB ≈ 11k steps), so one self-looping record was walked that many times, by the caller's
design. Now each `ar_ddo_to_export[n].path` may have at most `SCALAR_BOUNDS.pathSteps` (32) steps,
the bound an SQO component path already has. There is no new key and no new number. A longer path
is refused at open by `grid.ts` `assertDeclaredPathSteps`, called from `distinctExportDdos`, so in
`openExportGridInScope` it comes with the other caller checks: before identity dedupe, Gate A/B,
the plan compiler or any record read. The refusal is `request.invalid_options`, whose
`publicMessage` is `ar_ddo_to_export[<n>].path has <steps> steps; at most 32`, where `<n>` is the
caller's own index. The path is refused, never cut. This applies on the request path and on the
background artifact build (the same opener).

Wire: an export declaring a path over 32 steps, which was accepted before, is refused before the
first line. Shipped and tool-built paths are a few steps long.

Gate: `test/unit/export_declared_path_bound_native.test.ts`, driven through
`toolExportGetExportGrid`: 32 steps export; 33 steps are refused with the caller's index after a
removed duplicate; an 11 001-step path of no ontology node is refused by the bound, not by Gate B
or the compiler. Three mutants were tried, and each turns the gate red: an off-by-one bound, no
check, and the index narrowed after dedupe.
