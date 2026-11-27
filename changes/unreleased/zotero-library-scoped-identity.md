---
title: "Zotero import: the same item key from two Zotero libraries now gives two records."
type: changed
audience: user
date: 2026-11-27
breaking: false
wc: WC-2026-11-12-zotero-csl-json-import
---
A Zotero reference is now identified by its key **and** its library. Before, an item of a group
library whose key happened to equal one of your personal library's keys **updated** that
reference's record; now it creates its own. The code field stores the item's full Zotero URI
(`http://zotero.org/users/…/items/<key>` or `…/groups/…`) instead of the bare key.

Records imported earlier hold only the bare key. Each is matched by the key from whichever
library is imported first, and from then on holds that library's URI. If one import carries the
same key from two libraries and both would reach such a record, nothing is imported and the
report names the record: import the libraries in separate runs.
If another library's import binds such a record while your import is running, your item is
refused (never written over it) and the report names the record: import it again to give it its
own record.
