---
title: A failure of the embedding service no longer empties the semantic index of the records being indexed.
type: fixed
audience: admin
date: 2026-12-11
---
When the service that computes the semantic index was unreachable or timed out while a changed record was being indexed, the indexer treated the record's search groups as removed and deleted everything stored for them. An outage during indexing therefore emptied the index of every record it touched. Now a failed embedding writes nothing and deletes nothing, and the record is retried later.
