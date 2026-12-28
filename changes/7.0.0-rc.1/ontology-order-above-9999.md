---
title: An ontology record with an order above 9999 no longer stops the rebuild of its whole ontology.
type: fixed
audience: admin
date: 2026-12-23
wc: WC-2026-12-23-ontology-order-number-range
---
The order column holds numbers up to 9999. A record with a larger one made the whole batch or rebuild fail with an internal error that named no record. Now that node is projected without an order, the rest is projected, and the message names the record. Correct its order and project it again.
