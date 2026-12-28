---
title: The graph of a record says when relations are missing and loads them.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
- A relation field with more relations than one page showed only that page, as if it were complete. The graph now adds a *+ N more* node that loads the next ones.
- When the count of the records that point to this one failed, the graph looked complete. The button to load more now stays available.
- The *Graph* button of a row in a graph list did nothing. It opens the graph of its section now, and says so when the record names none.
