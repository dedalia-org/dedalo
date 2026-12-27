---
title: Adopting a site builder finds an old Apache virtual host with a wildcard name.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
`provision adopt` refuses while an old virtual host answers for one of the sites, but it only compared exact names. Under Apache, one with `ServerAlias *.example.org` could go on answering in place of the new one. It is now named and refused like the others.
