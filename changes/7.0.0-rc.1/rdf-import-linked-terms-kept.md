---
title: Import RDF keeps the valid links of a term when another of its fields is refused.
type: fixed
audience: user
date: 2026-12-24
---
When a linked term (a mint, for example) was created from its own page, one field the ontology maps
wrongly made the import drop every record that term links, and a later import did not add them. Only
the refused field is skipped now. A page that repeats one very long address many times is refused
instead of using up the server's memory.
