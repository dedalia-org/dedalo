---
title: Maintenance warns before an automatically numbered column runs out of numbers.
type: added
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-database-info-id-headroom
---
Several tables number their rows from a counter that stops at about 2.1 billion — among them
the activity log's record number, which stays that size in this release. At that limit every
new row is refused, and the activity log would stop recording without an error anyone sees.
*Maintenance → Database info* now shows a warning, even while folded, when such a column has
used 80% of its range, and the server says the same in its log when it starts. Nothing to do
until the warning appears; then plan the change with the Dédalo maintainers.
