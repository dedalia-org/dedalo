---
title: Semantic searches now use the vector index instead of reading every stored fragment.
type: fixed
audience: admin
date: 2026-11-30
breaking: true
wc: WC-2026-11-30-rag-store-unsupported
---
The vector index of the semantic search was never used: the searches compared the question with
every stored fragment of the model, which grows slower with every indexed record. Now they use the
index, and they keep searching until they have as many results as asked for, so a search limited
to a small section still finds its fragments. **Requires pgvector 0.8 or newer** in the vector
database: with an older one every semantic search is refused with `rag.store_unsupported`
instead of returning short results — upgrade it with `ALTER EXTENSION vector UPDATE`.
