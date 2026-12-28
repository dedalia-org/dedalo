---
title: Closing an import or upload tool also closes its upload area.
type: fixed
audience: user
date: 2026-12-27
---
The Zotero and MARC 21 import tools left the drop handlers of their upload area in the page after they
were closed. The upload tool and the CSV import, closed while their upload area was still loading, went on
drawing it and left an error in the browser console.
