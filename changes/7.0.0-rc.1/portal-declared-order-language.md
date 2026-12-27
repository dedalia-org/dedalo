---
title: A portal's permanent order no longer depends on the language of whoever saves.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-10-31-portal-order-model
---
A portal kept in order by a translatable column was sorted in the language of the last person who saved it. It now
uses the installation's main data language, and another language for the records that have no text in that one.

An `order` set on a column that cannot be sorted (a link, an image, an information field) is now ignored. It used to
make every change of that portal fail, and the deletion of the records linked in it.
