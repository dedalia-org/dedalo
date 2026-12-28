---
title: Docker: large searches no longer fail with "No space left on device".
type: fixed
audience: admin
date: 2026-12-27
---
PostgreSQL had the 64 MB of shared memory Docker gives a container by default. A search over a large thesaurus can need more, and stopped with `could not resize shared memory segment`. The two stack files now allow 1 GB, used only when a query needs it. The next image update restarts PostgreSQL once, for a few seconds, to apply it; the data is not touched. The optional vector store takes it with your next `ddc up -d` ([the stack](./install/docker.md#the-stack)).
