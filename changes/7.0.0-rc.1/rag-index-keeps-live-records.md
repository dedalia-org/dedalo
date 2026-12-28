---
title: A repair of the semantic index never removes a record that was recovered while it ran.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A record recovered or created while `rag_drain --reconcile` was running could be taken out of the semantic
index, and stayed out until its next save. A waiting record now keeps its place in the queue, and a record that exists is indexed, not removed.
