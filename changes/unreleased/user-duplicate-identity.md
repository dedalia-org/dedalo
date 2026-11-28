---
title: Duplicating a user no longer copies its username, password or email
type: security
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-user-duplicate-identity
---
Duplicating a record in Users now gives a template account: the new record has no username, no password and no email, so an administrator sets its own before it can log in. Before, the copy shared the original's login, and deactivating the original did not stop that name from logging in. A username that more than one account holds now cannot log in at all; the server log names the accounts so each can be given its own username. The one exception is the root account: if another record is given root's username, root still logs in and the other record cannot use that name.
