---
title: A database that is not UTF8 is refused by the installer and at server start; new ones get the locale C.UTF-8.
type: fixed
audience: admin
date: 2026-12-11
breaking: true
---
A PostgreSQL cluster set up under `LANG=C` creates `SQL_ASCII` databases by default, and a Latin locale creates `LATIN1` ones. Dédalo installed into them without a word: on `SQL_ASCII`, accent- and case-insensitive search quietly missed records and the server stopped checking the encoding of what was written; on `LATIN1`, the first non-Latin character failed.

The installer now refuses such a database, on the Database screen and when the run starts, and names the command that creates a correct one: `CREATE DATABASE <name> OWNER <role> ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8' TEMPLATE template0`. The server refuses to start on a database that is not UTF8 (exit 78, so systemd does not restart it) and says so in one log line. A database that cannot be reached still starts as before.

New databases, on every install route and in the Docker stacks, are created with PostgreSQL's own `C.UTF-8` locale, so letter case is ignored in the same way on every system. The installer also refuses an empty database where `lower('É')` is not `é` (one created with the plain `C` locale): a search there would miss accented, Greek or Cyrillic capitals. A database already in use keeps its locale and is not refused for it. Under `C.UTF-8` PostgreSQL orders text by character code: a list sorted by a text column puts `Ávila` after `Zaragoza`. That was already so on the Production route; it is new for a new Docker installation.

**Action needed** only if your server now refuses to start with *is not UTF8*: move the data into a new UTF8 database (dump, create it as above, restore), and point `DB_NAME` at it.
