---
title: An ontology update can no longer push a grouper section's record counter near its limit because of one edited typology or parent value.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
When an ontology update, rebuild or reconcile creates the grouper records for
hierarchy and ontology typologies, it creates them at the id that the stored data
names. A mistyped typology id, or a parent locator edited to a very large number,
raised that section's record counter permanently, close to its maximum. The creation
now checks the same headroom limit as the CSV and file imports. A record more than
10 000 ids above the section's counter is not created. The ontology update goes on without
it: every ontology is still derived, and the report names the refused record, its id and
the records that point at it. Correct the parent value in those records, then run the
update again.
