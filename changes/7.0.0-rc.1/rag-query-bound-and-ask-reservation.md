---
title: Semantic search questions are limited to 4 KB, and a grounded answer reserves what it really sends to the model.
type: fixed
audience: developer
date: 2026-12-11
wc: WC-2026-12-11-rag-query-bound-and-ask-ceiling
---
The semantic search actions accepted a question of any size, and `ask` sent it whole to the language model. A question over 4096 bytes is now refused with `request.invalid_options` before anything is embedded or sent. `ask` reserves its spend from what it actually sends (question, passages and answer), counted so that text without spaces (Chinese, Japanese) is not under-counted, and the model is told to stop at the reserved answer size. Searching images by text now answers an error when the image encoder is unavailable, instead of an empty result. See [the RAG API](./administration/ai/rag.md). A question that contains a null character is also refused as an invalid request, before anything is charged; it answered an internal error.
