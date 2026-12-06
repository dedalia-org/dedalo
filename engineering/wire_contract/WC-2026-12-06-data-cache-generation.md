# WC-2026-12-06-data-cache-generation — a cached read that overlaps a record write is served, never memoized

- **Date:** 2026-12-06 (RC deep audit — RCX-271; lane W1).
- Code: `src/core/section_record/save_event.ts` (`currentSectionDataGeneration`,
  `mayMemoizeDataReadAt`, bump in `notifySectionDataListeners`);
  `src/core/relations/request_config/explicit.ts` (hierarchy types, ontology sections),
  `presets.ts` (active presets).
- Related: RCD-45 ontology generation (`mayMemoizeAt`), whose data-side twin this is.

## Shape before

Data-listener caches cleared on a record write, but a read in flight across the clear stored
its pre-write answer AFTER the clear — stale until the next write. A read inside an open
transaction (uncommitted state) was memoized too.

## Shape after

The reader captures the data generation before its first await and memoizes only when no
transaction is open and the generation is unchanged. The answer is still served. No wire
shape changes; only staleness.

## Keys a client can no longer send

None.

## Gates

`test/unit/data_cache_generation_native.test.ts`: the bump; raced reads of hierarchy1,
ontology35, dd1244 are served but re-read; a presets read inside a transaction is re-read
after it. Mutants (measured): no bump → bump + hierarchy1 + dd1244 legs red (ontology35 is
double-held by the ontology generation); presets unguarded → its raced + transaction legs red.

## Addendum 2026-12-06 — the rule is the CHANNEL's, with a census (review of 6e0dc8f440..02aafadd0f, S2)

The first cut guarded three caches; the same build-then-set race stayed live in every other
record-write-channel cache (authorized projects dd153, the relations datalist, select_lang,
lang names, environment project langs, the TM bare count, term_resolver, the ts_object
child cache). Now every `registerSectionDataListener` / `createDataCache` registrant memoizes
through `memoizeDataReadAt` (record data) or `memoizeDerivedReadAt` (record data AND
ontology — `currentDerivedGenerations` captured before the first await), or is pinned in the
census's exemption list with its reason: own equivalent guard (model_section pairingEpoch,
observer build token, the SecurityCache generation), a promise stored before its first await
(permissions tmNoteFacts, security_access_datalist), a TTL-bounded estimate or DDL presence
(src/core/search bare_count / sql_assembler / search_store). Census + outcome legs:
`test/unit/data_cache_generation_native.test.ts` (TRIPWIRES.md row, db tier). Mutants
(measured): the derived helper ignoring the data generation → the dd1244 and dd153 legs red;
a bare `.set(` (lang_names) or an off-guard slot assignment (select_lang) → the census red.

## Addendum 2026-12-06 — per CACHE, per write site, and an outcome leg per adopter (review 4 of ab052a0e6f, S2)

The census matched a guard name anywhere in a FILE, so one call site reverted to the
ontology-only `memoizeAtGeneration` stayed green beside a guarded one. Now it is judged per
cache: a data cache is a `createDataCache` binding or any map/slot a
`registerSectionDataListener` callback clears (directly or through a same-file function),
so a `createOntologyCache` cleared there counts. Every write to one goes through
`memoizeDataReadAt`/`memoizeDerivedReadAt` (a slot: on a guarded line); `memoizeAtGeneration`,
`cacheSet`, a bare `.set(` or any other callee is unguarded; comments are stripped first. A
registrant in which no data cache is found is red unless pinned. Planted controls cover each
shape. Spelling migration, no outcome change: `request_config/explicit.ts` (hierarchy1 /
ontology35 lists) guarded both generations as `mayMemoizeDataReadAt` + `memoizeAtGeneration`
(behaviourally equal); it now spells that `memoizeDerivedReadAt`, the one form the census admits. Stale site
exception dropped: `environment.ts#pgVersionCache` (no data listener clears it).
Outcome legs for every adopter: the query tap counts the statements of the read after a raced
one (fresh > cached). Reads whose capture follows an await (getCountDataGroupBy, the
target-section datalist, the TM bare count) take the clear from INSIDE the read: a
call-through spy on a dependency it calls after its capture fires the record-write event
once (a `fired` floor proves it ran). Mutants (measured, one site at a time): getMainLang,
getTermTextByLocator, getLangCodeBySectionId, resolveProjectLangs, getLangNameFromCode,
getProjectsDefaultLangs, datalist, getCountDataGroupBy, tmCount, filter_projects reverted to
an unguarded write → its own leg red; getMainLang → `memoizeAtGeneration` → leg + census red.

Whole-file pins are exact too (review 5): a pinned registrant that calls the data guard, or
whose every data cache is guarded, is a STALE pin and the census is red until it is dropped
(planted control included).
