---
title: Publication API v2 relation resolution now keeps the stored order.
type: fixed
audience: admin
date: 2026-12-07
breaking: false
wc: WC-2026-12-07-publication-api-v2-resolve-keeps-order
---
`resolve_relations` used to return related rows in database order (effectively by `section_id`), so a case whose events were stored as 39, 16, 49, 48, 17 came back 16, 17, 39, 48, 49 and timelines or document sequences built from that order were silently re-sorted. Resolved rows now follow the order of the stored relation, at every nesting level. A repeated id resolves once, at its first position; an id with no published row is left out without moving the rest. Each requested column is also read once for the whole page instead of once per row.
