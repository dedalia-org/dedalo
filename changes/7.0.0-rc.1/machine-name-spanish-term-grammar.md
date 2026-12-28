---
title: A Spanish Term that would become a malformed machine name is refused.
type: fixed
audience: developer
date: 2026-12-11
wc: WC-2026-12-11-machine-name-derived-grammar
---
On an ontology node that uses a machine name and whose *Machine name* field is empty, the Spanish
Term is still read as the name, and so is a local override's Spanish Term while the override states
no *Machine name*. A Term with surrounding spaces or a control character was published as the
machine name (a table or column name). Such a save is now refused, as it already was for the
*Machine name* field, and the [machine names](./core/ontology/machine_names.md#local-overrides)
page explains how an override's Spanish Term renames a node.
