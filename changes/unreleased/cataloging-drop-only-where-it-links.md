---
title: The cataloging tool only accepts a drop where the record can be linked
type: fixed
audience: user
date: 2026-12-18
---

- Dropping a record on a term whose section cannot hold the link is refused, and no empty term is created.
- If the server does not save the link, the tool offers to delete the new, empty term.
- If the server's answer to the link is lost, the tool first checks whether the record was linked. It never offers to delete a term that holds it.
