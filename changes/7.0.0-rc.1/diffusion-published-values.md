---
title: Published XML languages, durations, small map areas and RDF links are now correct.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-diffusion-published-values, WC-2026-11-13-geolocation-representative-point, WC-2026-12-18-diffusion-map-custom-weight
---
- XML: a language without an entry in a short internal list was named by its first two letters, so Aragonese was
  published as Arabic. It is now named by its two-letter ISO code, or by its whole Dédalo code when it has none.
- Durations are written in every interface language, not in English for those outside a list of ten.
- The point of a small area (a trench, a room) could be placed kilometres away. It is now inside the area's bounds.
- RDF: links to the children of a term were missing, and after a correction of `xmlns` one older file stopped the merged
  document from being built.
- A field that repeats one long value many times is now held back at its column's limit instead of exhausting memory.

Publish the affected sections again to correct what is already public.
