---
title: Semantic search no longer misses matching texts.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-rag-seed-typed
---
In a very large index, a search limited to a small section could come back short or empty although matching texts
existed. A record whose linked term had no text yet is indexed again when that text is written. The assistant no longer
loses passages of texts translated into several languages.
