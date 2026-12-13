---
title: A "cited by" search no longer answers about a record the user cannot see.
type: security
audience: user
date: 2026-12-11
wc: WC-2026-12-11-references-leaf-record-scope
---
A user limited to some projects could ask which of their records cite a record of another project. The relation list refuses that record, but the search answered anyway. The search now checks the cited record with the same rule as the relation list, and refuses a record outside the user's scope.
