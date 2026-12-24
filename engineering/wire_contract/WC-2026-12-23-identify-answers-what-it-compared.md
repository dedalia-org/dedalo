# WC-2026-12-23-identify-answers-what-it-compared — partial, voters, shared values (RDA-790/791/807/808/811/829/830)

**Adopted:** 2026-12-23 · **Area:** `dd_identify_api`, the `cluster` run of `tool_identify`

## Shape before (TS)

`identify_by_image` read one window of the nearest rows: when none of them was readable it answered no
results, though readable ones stood below. `get_proposals` `provenance.votes` counted every neighbour that
stated any value, not those that stated the proposed one; a link value and its `distribution` were bare
locators. A cluster's consensus compared each member with the first. A profile criterion with
`image_similarity`, or with a mode that cannot read its component, was accepted and never compared.

## Shape after (TS)

- `identify_by_image` data gains `partial` (boolean, always present): `true` when the search stopped at its
  row ceiling before the end of the index, with one `warnings[]` line. The window grows until `limit`
  readable records are found or the index ends.
- `get_proposals` `provenance.votes`: the neighbour records that hold the proposed value;
  `provenance.voters` (new): those that hold any value of the criterion. For a date range both are the
  records summarised in it. A `distribution[]` entry for a link carries its `locator`.
- A cluster consensus is `agreed` / `partial` only for a value every stating member holds, whatever the
  record order; its `value` is that shared value, `locators[]` (new, link criteria) the records behind it.
  Dates read as years.
- `identify.invalid_profile` also for `image_similarity` and for a mode that does not compare what its
  component holds (the message names both). An `ignored` criterion is not judged.
- A seed whose `section_id` no record can have (a fraction, over 2147483647) is `request.invalid_options`,
  never truncated.

## Gates

`identify_by_image` RDA-790, `identify_propose` RDA-829, `identify_cluster` RDA-811, `identify_profile`
RDA-807/808, `client_identify_value_names` RDA-830.

**Fixture interaction (DEC-14b):** none.

## Addendum 2026-12-24 — a shared range, a voted number (RDA-1726, RDA-1704)

**Before.** The `value` of an agreed date was the span of all the members (100–200, 150–250 and 180–190
read `100–250`). A number was voted in rounded buckets: `votes` counted the whole bucket, the value
offered was the first one read, and every `evidence[]` row quoted it.

**After.** An agreed date reads as the years ALL of them cover (`180–190`), and a number
every member holds as that number. Numbers and dates that meet only through the criterion's tolerance share
nothing outright and read as their spread (`4.9 – 5.1`). Numbers within the tolerance of each other are one
candidate, offered as the recorded number with the most weight within the tolerance of it: `votes` counts the records that hold exactly it, `confidence` and `distribution[].share`
are the group's, and an `evidence[]` row quotes what its own record holds. Gates: `identify_cluster`
RDA-811, `identify_propose` RDA-1704.

## Addendum 2026-12-24 — a date is searched in the form it is stored (RDA-1654)

**Before.** The candidate search asked every date field for a `start`, so a `date_overlap` criterion on a
`period` field was refused by the search or found nothing, and on a `range` field missed a span that began
before the seed's and covered it.

**After.** The question follows the field's `date_mode`: `range` by overlap, `period` by its duration in
years, `date` and `time` by their start. `find_matches`, proposals and clusters return the records they
missed. Gate: `identify_scope_native` RDA-1654 (each mode, required and not).

Also (RDA-935): the values compared are charged to the request budget, and a cluster run cancelled while
it reads what its groups agree on answers `stopped: true` with the groups found.

## Addendum 2026-12-24 — a criterion that reads nothing; a measurement that disagrees (RDA-1703, 1638, 1653)

**Before.** `normalized_text` on an image, a map, a JSON document or a record id, any mode on a computed
relation, a path starting outside the profile's `sectionTipos`, and a relation that does not lead to the next
step's section were accepted and read nothing. With `exactSetIdentity`, a date or number that disagreed did
not withhold `same_type`, though a missing one did.

**After.** Each of the first group is `identify.invalid_profile`, its message naming the criterion (a virtual
section counts as its real one; an `ignored` criterion is not judged; a relation that declares no target is
accepted, and a section a tool links into the relation is one of its targets). With `exactSetIdentity`, an identifying date or number whose comparison disagrees withholds
`same_type`. Gates: `identify_profile` RDA-1703/1638, `identify_match` RDA-1653.
