---
title: The check of the published tier no longer says "nothing is published" when it cannot know.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
When the publication domain of the configuration does not exist in the ontology, the check and the clean-up of removed
languages reported a clean result. They now report the domain as the problem. Old files of an element that publishes
several sections are now found for all of them.
