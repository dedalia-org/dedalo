---
title: A Zotero import now reads at most 64 MB of exports at once.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-28-zotero-batch-size-ceiling
---
Each Zotero export was already limited to 64 MB, but an import of many exports read them all into
memory before writing anything, so a large upload could exhaust the server for every user. The
exports of one import may now add up to 64 MB, the same limit as the CSV and MARC21 imports. A
larger import is refused before anything is read or written, with a message giving its size and the
limit: import the exports in smaller batches.
