---
title: The RDF import makes no duplicate term and no term that nothing links to.
type: fixed
audience: user
date: 2026-12-23
---
When the imported document itself described a linked term, the term was looked for by its own address only, so a record that held one of its equivalent addresses got a duplicate. Its equivalents are now searched too. A term that only a term left out of the import led to (a region inside a mint, for example) is no longer created. When one end of a date cannot be read, the report says so.
