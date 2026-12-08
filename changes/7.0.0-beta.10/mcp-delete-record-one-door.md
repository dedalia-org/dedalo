---
title: The AI assistant and MCP record delete now obey the same rules as deleting in the web client.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-record-delete-one-door
---
With assistant or MCP write mode enabled, `dedalo_delete_record` skipped the checks the web
client's delete runs. A user who could edit the hierarchy registry could delete a hierarchy
or ontology record without being a global administrator, and the deletion left that TLD's
ontology and thesaurus records behind; a thesaurus term with children was deleted and its
subtree orphaned; no Activity entry was written. The tool now uses the web client's delete:
deleting a registry record uninstalls its TLD and needs a global administrator, a record that
still has children is refused, and every deletion is logged in Activity.
