---
title: "A Time Machine preview needs the history grant, and a temporary editor copy reads no record."
type: security
audience: developer
date: 2026-12-06
breaking: false
wc: WC-2026-12-06-tm-preview-grant
---
The Time Machine preview of a component (`get_data` with `data_source:'tm'` and a `matrix_id`)
now answers empty unless the history row is that component's own and the user holds the
section's Time Machine grant and may read that component's past values. Before, a user with
only read access could preview any component's history of the record through a sibling it
could read. A temporary editor copy (`is_temporal`) now never uses its `section_id` as a
record: its Time Machine preview and its relation index answer empty. The application's Time
Machine tool already sends only allowed requests.
