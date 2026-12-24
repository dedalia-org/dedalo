# WC-2026-12-24-search-different-asks-for-a-value — `!=x` finds records that hold a value, in every family (RDA-1609)

**Adopted:** 2026-12-24 (owner ruling E-2) · **Area:** search, string and IRI fields

## Shape before (PHP, TS)

`!=x` is "has a value, and none is x". On a string or IRI field the first half asked only for a stored ENTRY of
the language: a field whose text had been removed (`{id, lang, value: null}`) answered `!=x`, and `!*` as well.
A json, a number and a relation field already asked for a value.

## Shape after (TS)

The first half is the `*` condition of the same field, on the field itself and over a linked record: an entry
of the language whose `value` (`iri` on an IRI field) is neither null nor empty text. A record is found by `!*`
or can be found by `!=x`, never by both. The internal builder mode `hasEntries` is gone.

## Gates

`search_deep_semantics_native` "an emptied field is empty and nothing else" (string, iri, json, number);
`builder_shallow_snapshot` (`differentHasValueShape`: the 324 string / iri `!=` cases, nothing else).

**Fixture interaction (DEC-14b):** none.
