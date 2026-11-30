---
title: The assistant and the AI searches now have firm size limits — tool calls per step, tool calls at once, similarity seeds, cluster neighbours and search rows.
type: security
audience: admin
date: 2026-11-30
---
A model could ask for any number of tool calls in one step, and all of them ran at once; a
similarity search started one full scan per stored fragment of the record; a clustering request
could ask each record for any number of neighbours; and a vector search returned as many rows as
the caller asked. Now one step runs at most `DEDALO_AGENT_MAX_TOOL_CALLS_PER_TURN` tool calls (16;
the rest are answered as refused, never run), at most `DEDALO_AGENT_TOOL_CONCURRENCY` at once (4),
and a tool result too large to send back is refused with a request to narrow the call. A
similarity search starts from at most `DEDALO_RAG_SIMILAR_MAX_SEEDS` fragments (8; the data
language and each text's first fragment first), a cluster asks for at most 50 neighbours per
record, and no vector search returns more than 1 000 rows. Each setting has a hard ceiling a
configuration cannot pass.
