---
title: An import cannot raise the record numbers of a section step by step.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-11-30-explicit-id-ceiling
---
A row, a call number or a file name may create a record at most 10 000 numbers above the section's last
one. That limit was asked of each row on its own, so a file whose numbers stepped by 10 000 could push the
section's numbering as far as it liked, for good. The limit now holds for the whole import, all its
files together. A catalogue numbered without large gaps imports as before; a global administrator can still
confirm a large jump.
