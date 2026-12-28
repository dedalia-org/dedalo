---
title: Failed hierarchy and ontology operations no longer show internal error text.
type: security
audience: admin
date: 2026-12-17
breaking: false
---
When generating or rebuilding a hierarchy, rebuilding an ontology TLD, or running an
ontology update failed partway, the report showed the raw error text. That text can
contain database statements and internal names. The report now gives a plain sentence
(and the error code when there is one), and the full error is written to the server
log.
