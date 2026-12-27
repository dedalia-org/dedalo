---
title: The data propagation tool opens again on a field holding a link that could no longer be chosen today.
type: fixed
audience: user
date: 2026-12-22
---
When a relation field already held a link that is no longer a valid new choice (a thesaurus term since unmarked as selectable, a record of a section the field no longer points to), the propagation tool stopped with "The linked record was refused by the relation constraint", so that link could not even be removed from all the records. The tool now opens with the value the record holds. New links added in the tool still follow the field's rules, and each record is still checked when the propagation runs: a link that is no longer valid can be deleted everywhere, but it is not added to a record that does not already hold it. Some older links, stored without their relation type, were also taken for new ones whenever their field was written back, so deleting another link of the same field could fail on those records; they are now recognised.
