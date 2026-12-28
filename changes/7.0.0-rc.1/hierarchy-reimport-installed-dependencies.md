---
title: Ticking a new thesaurus no longer re-imports the installed thesauri it depends on.
type: fixed
audience: admin
date: 2026-12-11
---
In Maintenance › Install hierarchies, ticking a new thesaurus also ticked the thesauri it
declares, including those already installed, which then were re-imported and their data
replaced. Installed dependencies are no longer ticked: only the hierarchies you tick yourself
are replaced.
