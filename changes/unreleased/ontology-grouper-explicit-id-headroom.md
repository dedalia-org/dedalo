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
10 000 ids above the section's counter is refused with a message that names the
section and the id. Nothing is written, so you can correct the stored value and run
again.
