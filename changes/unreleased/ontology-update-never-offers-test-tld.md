---
title: An ontology update no longer fails because the test suite's `test` TLD was offered or selected.
type: fixed
audience: admin
date: 2026-11-27
wc: WC-2026-10-30-ontology-file-digests, WC-2026-10-30-update-door-refusals
---
`test` is the test suite's own fixture ontology and never belongs on an installation, so an
update always refuses it. A master that had exported it still listed it, and an installation
with `test` in `ACTIVE_ONTOLOGY_TLDS` had it ticked by default: the whole update was refused
("TLD(s) an update never replaces … test"). Now a master never exports, lists or serves
`test`, and the update panel never offers or sends it. If your `ACTIVE_ONTOLOGY_TLDS` names
`test`, remove it from the configuration; it has no effect. An ontology master should re-export
its ontologies once after updating, so its published `ontology.json` no longer mentions `test`.
