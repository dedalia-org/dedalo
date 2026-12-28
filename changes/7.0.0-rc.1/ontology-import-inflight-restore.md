---
title: A failed ontology update now restores the ontology it was importing when it failed.
type: fixed
audience: admin
date: 2026-12-11
---
When an ontology update failed with an error in the middle of importing one ontology, the
ontologies imported before it were restored but the one being imported was not, while the message
said the previous state had been restored. Every failure now restores that ontology too.
