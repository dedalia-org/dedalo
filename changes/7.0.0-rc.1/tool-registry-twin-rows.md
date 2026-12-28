---
title: A tool switched off in Register tools stays off even when the registry holds a duplicate record for it.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-tool-registry-one-row-per-name
---
An older registry could hold two records for the same tool. Register tools changed the first
one, but the toolbars and the permission check kept reading the second, so a tool you
switched off could still appear and open. Every part of the application now reads only the
first record of each tool. The Register tools list shows such a tool once and names the
duplicate records it ignores, so you can delete them.
