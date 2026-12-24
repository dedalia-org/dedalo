---
title: A hierarchy or ontology registry record can no longer be emptied
type: changed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-28-record-delete-one-door
---
**Delete data** on a record of the Hierarchies or Ontologies section is refused, for administrators too: it left the vocabulary installed with no name, type or state. To remove a vocabulary, delete the record itself. An API client that deletes such a record must send `delete_mode: "delete_record"`; without it the call is refused. The delete dialog of these two sections no longer offers *Delete data*.
