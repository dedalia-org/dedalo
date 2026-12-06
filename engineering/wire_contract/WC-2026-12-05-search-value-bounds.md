# WC-2026-12-05-search-value-bounds — a search value is bounded, a q_split leaf fans out to at most 256 terms, a number leaf holds one '!='

- **Date:** 2026-12-05 (RC deep audit RCX-022, RCX-023, RCX-024, RCX-044; lane W3).
- **Why:** a filter leaf's `q` was `z.unknown()`, bounded only by the body cap, and every builder
  under it read the whole value: `q_split` fanned one multi-MB `q` into millions of SQL fragments
  (≈420× heap amplification before any statement was sent); the number classifier recursed once
  per `!=` and re-classified the remaining chain each time (40 KB → ~18 s of event loop); the
  tokenizer's `/\s+(\*)/g` and the match trim's `[ws]+$` were O(n²) on a whitespace run.
- **Shape before:** any `q` the body cap allowed; any number of q_split terms; `'!=!=5'` read as
  a double negation.
- **Shape after (new refusals):**
  - rqo-level sqo: a leaf `q` string longer than 65536 characters, or a non-string `q` whose
    serialized size passes 65536 bytes → `request.invalid_rqo` (issue path `…q`);
  - every client SQO through `sanitizeClientSqo` (options-bag and tool SQOs too): any string in
    the tree longer than 65536 characters → `search.invalid_sqo`;
  - a `q_split` leaf that splits into more than 256 terms → `search.invalid_sqo` — refused,
    never truncated (a dropped word widens the result);
  - a number leaf whose value after a leading `!=` starts with `!=` again → `search.invalid_sqo`.
  Bounds: `SCALAR_BOUNDS.searchQ`, `searchQBytes`, `searchTerms` (src/core/concepts/scalar_bounds.ts).
  Every accepted value gives the same tokens and the same SQL as before (the tokenizer and the
  match trim are differential-tested against the retired regexes).
- **Compatibility:** a producer that sends a value past a bound (64 KiB, 256 search words, a
  doubled `!=`) gets a typed refusal instead of a stall. The bound is the gate; this entry makes NO
  claim that first-party producers stay under it (no gate checks producers, and the first such claim
  was false: relation_list's "open related records" pinned its window with ONE csv `section_id` `q`
  holding every related id, over 64 KiB for a heavily cited record, ≈ 9.4k six-digit ids). That
  producer now pins the window with a `references` leaf whose size does not depend on the related
  set (WC-2026-12-05-search-references-leaf). A client flow that builds a `q` from an unbounded
  collection is a defect of that flow: pin the set server-side instead.
- **Gates:** `test/unit/search_bounds_linear_native.test.ts` — wire and sanitize caps at and past
  the bound; the token cap at 256/257; the nested `!=` refusal; seeded differentials (tokenizer,
  match trim) against the retired regexes; N vs 4N timing of the tokenizer, the number leaf and
  the match trim (test/helpers/linear_timing.ts). Mutants (retired tokenizer regex, retired trim
  regex, recursion restored, caps removed): each red.
