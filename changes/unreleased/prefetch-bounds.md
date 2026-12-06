---
title: "Lists no longer load linked records that no column shows."
type: fixed
audience: admin
date: 2026-12-06
breaking: false
wc: WC-2026-12-06-prefetch-bounds
---
A list read loaded ahead the linked records of every relation field of each row, even when no
displayed column used them; one large page could use hundreds of megabytes. It now loads
ahead only the linked records of the displayed columns, with a fixed limit per read and per
batch. The answer is unchanged.
