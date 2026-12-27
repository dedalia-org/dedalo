---
title: The reconcile command refuses an argument it does not know, an empty scope and an ontology apply under a running server.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
`scripts/reconcile.ts run <name> --apply` with a misspelled `--scope`, `--scope=x` or an empty value ran over the whole installation. It is now refused before anything is read, and so is a scope for a check that cannot be narrowed. An apply that rewrites the ontology is refused while the service is connected to the database, because the service would keep answering with the old ontology: apply it in Maintenance > Reconcile, or stop the service first.
