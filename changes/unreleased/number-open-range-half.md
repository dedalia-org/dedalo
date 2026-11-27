---
title: A number search with only one end of the range (5... or ...5) now finds the values on that side.
type: fixed
audience: user
date: 2026-11-27
breaking: false
wc: WC-2026-11-12-section-id-open-between
---
In a number field, `5...` now finds the records with a value of 5 or more, and `...5` finds the
records with a value of 5 or less, negative values included. Before, `5...` found nothing and
`...5` left out negative values. Three dots with no number on either side (`...`) are now an empty
search field and filter nothing; before, they found only the records whose value is 0. A closed
range such as `1...9` is unchanged. The Id field already worked this way. A search preset saved in
Dédalo v6 with an open number range such as `5...` now returns records where it returned none.
