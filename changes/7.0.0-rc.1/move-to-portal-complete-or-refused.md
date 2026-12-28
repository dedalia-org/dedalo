---
title: move_to_portal no longer leaves half-moved records, empty records or links that cannot be removed.
type: fixed
audience: admin
date: 2026-12-23
---
- The link it writes can be removed in the edit form, like any other.
- A record whose fields are empty gets no new, empty record.
- A definition with a wrong component is not run, instead of moving everything except that component.
- A record whose value has a qualifier the definition does not map is left as it was, and named in the report.
