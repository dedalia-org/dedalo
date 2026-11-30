---
title: A fresh install now completes on a database whose required extensions a superuser created in advance.
type: fixed
audience: admin
date: 2026-11-30
---
When policy forbids the install role to run `CREATE EXTENSION`, the documented workaround is to have a superuser create `btree_gin`, `pg_trgm` and `unaccent` in the empty database first. The installer accepted that database, but the database step then always failed with `must be owner of extension btree_gin`, because the install seed set a comment on each extension and only an extension's owner may do that. The seed no longer carries those comments, which meant nothing to Dédalo, so the restore succeeds over extensions that another role owns.
