---
title: Delete data on a virtual section no longer empties a record that a hidden field still links.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-09-06-dataframe-delete-policy-on-slot
---
When a visible and a hidden field shared the record behind their notes, **Delete data** kept the note of the hidden field but emptied the record it pointed to. That record now keeps its data until the last note linking it is removed.
