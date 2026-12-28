---
title: One link to a section that is wrongly defined no longer stops a form, a list or a term from opening.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-10-28-section-definition-defects
---
When a record named a speaker, an index term, a related term or a coin of a section whose table is wrong in the ontology, the whole page answered an error. That link now shows as blank, like a link to a deleted record, and the rest opens. Opening the wrong section itself still says what is wrong with it.

The same holds for a publication and an export: one such link stopped the whole run. The healthy record is now published or exported with that value blank, and the server log names the wrong section.
