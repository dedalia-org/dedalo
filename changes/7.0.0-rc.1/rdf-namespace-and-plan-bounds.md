---
title: RDF import refuses oversized documents and plans before working on them
type: security
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-rdf-namespace-and-plan-bounds
---
A remote RDF document could make one import request do work far out of proportion to what it
imports: thousands of namespace declarations in one tag, or thousands of linked resources under
one property, each costing a pass over all the others. The importer now gives a document's
attributes their own size limit, accepts at most 16 384 namespace prefixes, and limits what one IRI
may plan (256 intermediate records, a weight of 16 384 operations and values). A document past
any of these is refused as too large before anything is written, so the work it causes stays in
proportion to its size. The file importer's field check likewise no longer slows down with
the number of fields a request names.
