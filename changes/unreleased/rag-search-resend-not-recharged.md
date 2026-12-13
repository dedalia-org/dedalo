---
title: A slow semantic search is no longer charged several times against the daily AI limit.
type: fixed
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-08-28-idempotency-key
---
When a semantic search, a passage retrieval or a text-to-image search took more than a few seconds (for example while the embedding model was loading), the browser sent the same request again, up to five times. Each copy was charged against the user's daily AI limit and sent the query to the embedding service again. The server now runs such a request once and answers the repeated copies with the first answer.
