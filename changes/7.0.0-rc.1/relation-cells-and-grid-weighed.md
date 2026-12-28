---
title: A list column over a field holding thousands of links shows the first 500 and their total, and the indexation grid of a long transcription no longer stalls the server.
type: fixed
audience: user
date: 2026-12-17
breaking: false
wc: WC-2026-11-30-inverse-emit-ceiling, WC-2026-11-10-indexation-grid-read-door
---
A list column showing a portal or autocomplete field resolved every linked record of the cell, however many there were; it now shows the first 500 and a closing `… (N)` with the total, like a backlinks column already did. Exports, published values and thesaurus term labels still carry every link. The indexation grid of a long transcription quoted each row by rescanning the whole text; the text is now read once per grid, with the same result, and the grid's quotes and relation cells count on the request's work budget, so an oversized request is refused instead of stalling the server.
