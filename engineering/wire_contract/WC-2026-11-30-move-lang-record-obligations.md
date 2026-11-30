# WC-2026-11-30-move-lang-record-obligations — a move_lang / move_locator execute is a record write: obligations discharged, pages locked, an occupied history lane refused

- **Date:** 2026-11-30 (W9 review of fc646cc2af^..b6f2941deb: S2-1, S2-2/3, S3-11, the W9_0 lane note).
- **Shape before:**
  - `move_lang` (src/core/update/transform/lang.ts) relabelled v7 items by ONE raw UPDATE per
    (table, column) and returned every moved address in one array (then one jsonb param for the
    TM tail); no post-write obligation ran — data-derived caches, the RAG index and observer
    mirrors stayed on the pre-move language until restart.
  - It relabelled TM rows into the target language even where that lane already held history,
    interleaving two languages' histories.
  - `move_locator`'s rebase walk (locators.ts) read each page unlocked, then wrote whole columns
    back: a user save committing in between was silently overwritten.
- **Shape after:**
  - move_lang execute is KEYSET-PAGED (500 rows): one statement locks a page FOR UPDATE and
    relabels it in SQL; the page's TM history follows; each moved row then runs
    `afterRecordWrite` (door `move_lang`, rag `index`, observed `keys` with the component's
    before/after items, actor = the job's principal or -1).
  - New refusal (same `refuse_collision` op): a row whose `toLang` Time Machine lane of the
    component is occupied — error line `move_lang: N row(s) in <table>.<column> already have a
    <toLang> Time Machine history of <tipo> — <from>→<to> refused there (the histories would
    interleave), data and history left in place`; data and history untouched. The dry run
    reports it identically.
  - The `update` delta for a (table, column) is ONE record with the run's total.
  - move_locator's executing rebase walk reads each page `FOR UPDATE` (a dry run locks nothing).
- **Compatibility:** report shape unchanged except the new refusal line/record.
- **Gates:** `transform_lang_native` (paged [2,2,1]; occupied lane refused; section-data fan-out +
  RAG index fire for a moved row; TM item census floored), `obligation_ledger_native` 7e (an
  observer of a relabelled key fires), `write_obligations_tripwire` B4 (lang.ts#dischargeObligations
  enumerated), `transform_locators_native` S2-1 (a concurrent save survives the walk).
- **Fixtures:** none.
- **Addendum 2026-11-30 (W9 review3 S2-1, #20):** the title's move_locator half was not true — only
  its page lock had landed. Now:
  - the PRIMARY MOVE is keyset-paged (500) and each moved row is a DEATH at the old address
    (`afterRecordWrite` door `move_locator`, observed `death` with the row's columns, rag null +
    a RAG `delete` of the old address) and a BIRTH at the new one (observed `birth`, rag `index`);
  - each rebased row of the walk runs `afterRecordWrite` (observed `keys` with every rebased key's
    before/after, rag `index`); Time Machine rows are rebased, no hook (history, not records);
  - the page locks are `FOR NO KEY UPDATE` (T1-19), not `FOR UPDATE` as written above;
  - the Pending-task CARRY runs FIRST, before the move enqueues obligations of its own (a
    carry after them re-addressed the death of the old address, and a rebased row's `removed`
    old locator, onto the new record);
  - BOTH transforms refuse an execute with no acting principal: `update.refused`, rule
    `move_lang_no_principal` / `move_locator_no_principal`, before any write (was: actor -1 for
    move_lang). The job door always carries one; a dry run asks for none.
  - Gates: `obligation_ledger_native` 7f (a moved referencer is mirrored at its new address) / 7g
    (a rebased referencer is mirrored at the moved target), `write_obligations_tripwire` B4
    (`locators.ts#dischargeAddressMove`, `#dischargeRebase`), `transform_locators_native` (RAG
    delete/index + fan-out per written row; no-principal refusal; the concurrency leg waits on
    `pg_blocking_pids`, no timer), `transform_lang_native` (no-principal refusal).
