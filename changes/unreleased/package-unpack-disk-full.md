---
title: A full disk while an ontology package is unpacked is an error, not a stopped server.
type: fixed
audience: admin
date: 2026-12-23
---
A write that failed while Dédalo unpacked an ontology package could stop the whole server or leave the import waiting for ever. The import now fails and says so.
