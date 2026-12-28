---
title: An RDF document with long addresses no longer uses memory many times its size.
type: security
audience: admin
date: 2026-12-23
---
The RDF import kept a separate copy of an address each time the document used it, so a small document with one very long namespace could take gigabytes of the server's memory. Each address is now held once. The other size limits of a document are unchanged.

The same holds for a long base address and a long language tag. A document whose base address is not a web address and is longer than 4096 characters is refused.
