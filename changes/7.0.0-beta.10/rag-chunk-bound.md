---
title: The semantic index no longer stores oversized fragments of Chinese, Japanese or unpunctuated text.
type: fixed
audience: admin
date: 2026-11-30
breaking: true
---
The indexer cut texts at a full stop followed by a space. Chinese and Japanese text, and long
transcriptions without punctuation, came out as one fragment of any size: the embedding model read
only its beginning, and the assistant's answers could send it whole to the model. Now no fragment
passes the configured size (and never 8 192 tokens): such text is cut at its own sentence marks
(。！？) or, failing those, at a fixed width, and an answer never sends a passage over its budget
whole. **Action:** re-index the records already in the semantic index (see *Backfill* under
*Operations* in the RAG administration guide); each record's fragments are cut the new way on its
next indexing, and the old fragments keep working until then.
