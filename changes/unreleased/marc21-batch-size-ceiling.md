---
title: A MARC21 import now reads at most 64 MB of files at once.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-28-marc21-batch-size-ceiling
---
The MARC21 import read every file of an import completely into memory, whatever its size and
however many there were, so a few very large exports could exhaust the server for every user. The
files of one import may now add up to 64 MB, the same limit as the CSV and Zotero imports. A larger
import is refused before anything is read or written, with a message giving its size and the limit:
import the files in smaller batches, or split a larger export in your ILS.
