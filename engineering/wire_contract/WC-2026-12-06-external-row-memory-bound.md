# WC-2026-12-06-external-row-memory-bound — the external row cache is a bounded memory

- **Date:** 2026-12-06 (RC deep audit RCX-076; lane W11).
- **Why:** `src/external/cache.ts` kept every fetched external row — and every miss — in a bare
  ontology-cleared Map that never expired. Any reader resolving fresh remote ids (a picked locator
  need not be stored: the echo door resolves it) grew the one Bun process without bound.
- **Shape after** (`src/external/row_memory.ts`, used by `cache.ts`):
  - a byte budget, new operator key `DEDALO_EXTERNAL_ROW_CACHE_BYTES` (64 MiB, at least 1 MiB),
    least recently used out first (a read refreshes recency);
  - misses (`not_found`) live in their own budget, one eighth of it — unknown ids evict only
    other misses, never a row;
  - a hard age: a row older than max(12 × soft TTL, 1 day), a miss older than max(soft TTL,
    1 min), is dropped at its next read, used or not. The floors keep soft TTL 0 ("always
    refresh behind the read") meaningful and keep the outage fallback ("last good row,
    stale") for at least a day;
  - an entry costs 256 + 2 × (key + row JSON) chars; one larger than its class budget is
    served and not kept.
  An ontology write still clears both maps (factory-built).
- **Compatibility:** a served view is unchanged. A row past its hard age is fetched again (during
  an outage longer than its hard age: `unavailable` instead of `stale`).
- **Gates:** `test/unit/external_row_memory_native.test.ts` (600 distinct ids through
  `fetchExternalRows` stay inside the row budget, the newest served without a call, the oldest
  fetched again; 400 misses stay in the miss budget and evict no row; hard ages, floors, recency,
  oversize, re-keep). `external_isolation_tripwire` now asserts the row cache is the row memory
  and its two maps are factory-built. Mutants red: no eviction, misses on the full budget, no
  hard age, no floor, no recency touch, oversize kept, read forgets.
