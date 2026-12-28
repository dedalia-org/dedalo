---
title: The API refuses a value sent under the wrong name, or to a computed field.
type: fixed
audience: developer
date: 2026-12-24
breaking: false
wc: WC-2026-11-21-empty-literal-stored-absent
---
These saves answered correctly and stored nothing a field reads; a JSON or map field also lost the value it had. They are now refused with `request.invalid_data` and nothing is written:

- an item that names none of the fields its component keeps its value in: `value` for a number or a JSON document; `start`, `end`, `period` or `hour` for a date; `lat`, `lon`, `zoom`, `alt`, `lib_data`, `sources` or `legend` for a map;
- any item sent to a component that computes what it shows (`component_info`, `component_inverse`, `component_relation_index`). A link sent to an index was even counted as a pointer on the record it named. Make the link on the record that points.
